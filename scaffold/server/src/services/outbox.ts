import crypto from 'node:crypto';
import type { ObjectId, WithId } from 'mongodb';
import { getCollections, type MessageDoc } from '../db.js';
import { emitWorkspaceEvent } from '../events.js';
import { sendViaPigeon } from '../pigeon.js';
import { getRedis } from '../redis.js';

const INSTANCE_ID = `srv_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
const LEASE_MS = 18_000;
const POLL_MS = 250;
const MAX_CONCURRENCY = 4;

// Atomic per-workspace cool-off + token bucket check in Redis.
// Pigeon capacity is 8 tokens refilling at 4/sec; we pace slightly below (7 cap, 3.8/sec)
// across all instances and strictly honour shared Retry-After cool-off windows.
const ACQUIRE_SLOT_LUA = `
local cooloffKey = KEYS[1]
local bucketKey = KEYS[2]
local nowMs = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local refillPerSec = tonumber(ARGV[3])

local cooloffUntil = tonumber(redis.call('GET', cooloffKey) or '0')
if cooloffUntil and cooloffUntil > nowMs then
  return { 'COOLOFF', math.ceil(cooloffUntil - nowMs) }
end

local rawTokens = redis.call('HGET', bucketKey, 'tokens')
local rawAt = redis.call('HGET', bucketKey, 'at')
local tokens = capacity
local at = nowMs
if rawTokens and rawAt then
  tokens = tonumber(rawTokens)
  at = tonumber(rawAt)
  local elapsed = math.max(0, (nowMs - at) / 1000.0)
  tokens = math.min(capacity, tokens + elapsed * refillPerSec)
end

if tokens < 1.0 then
  redis.call('HSET', bucketKey, 'tokens', tostring(tokens), 'at', tostring(nowMs))
  redis.call('PEXPIRE', bucketKey, 60000)
  local waitMs = math.ceil(((1.0 - tokens) / refillPerSec) * 1000.0)
  return { 'THROTTLED', math.max(50, waitMs) }
end

tokens = tokens - 1.0
redis.call('HSET', bucketKey, 'tokens', tostring(tokens), 'at', tostring(nowMs))
redis.call('PEXPIRE', bucketKey, 60000)
return { 'OK', 0 }
`;

async function acquirePigeonSlot(workspace: string): Promise<{ allowed: true } | { allowed: false; waitMs: number }> {
  const redis = getRedis();
  const res = (await redis.eval(
    ACQUIRE_SLOT_LUA,
    2,
    `pigeon:cooloff:${workspace}`,
    `pigeon:bucket:${workspace}`,
    String(Date.now()),
    '7',
    '3.8',
  )) as [string, number];

  if (res[0] === 'OK') return { allowed: true };
  return { allowed: false, waitMs: Number(res[1]) || 250 };
}

async function setWorkspaceCooloff(workspace: string, retryAfterSec: number): Promise<number> {
  const waitMs = Math.max(500, Math.ceil(retryAfterSec * 1000) + 250);
  const untilMs = Date.now() + waitMs;
  const redis = getRedis();
  await redis.set(`pigeon:cooloff:${workspace}`, String(untilMs), 'PX', waitMs + 500);
  return waitMs;
}

async function claimNextDueJob(): Promise<WithId<MessageDoc> | null> {
  const { messages } = await getCollections();
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);

  const doc = await messages.findOneAndUpdate(
    {
      direction: 'outbound',
      status: 'queued',
      next_attempt_at: { $lte: now },
      $or: [{ lease_expires_at: null }, { lease_expires_at: { $lte: now } }],
    },
    {
      $set: {
        lease_owner: INSTANCE_ID,
        lease_expires_at: leaseUntil,
        updated_at: now,
      },
      $inc: { attempt_count: 1 },
    },
    {
      sort: { next_attempt_at: 1, created_at: 1 },
      returnDocument: 'after',
    },
  );

  return doc as WithId<MessageDoc> | null;
}

async function rescheduleJob(jobId: ObjectId, delayMs: number, errorDetail: string): Promise<void> {
  const { messages } = await getCollections();
  const now = new Date();
  await messages.updateOne(
    { _id: jobId, lease_owner: INSTANCE_ID },
    {
      $set: {
        lease_owner: null,
        lease_expires_at: null,
        next_attempt_at: new Date(now.getTime() + delayMs),
        last_error: errorDetail,
        updated_at: now,
      },
    },
  );
}

async function processJob(job: WithId<MessageDoc>): Promise<void> {
  if (!job.client_ref) return;

  const slot = await acquirePigeonSlot(job.workspace);
  if (!slot.allowed) {
    await rescheduleJob(job._id, slot.waitMs, 'rate_limit_paced');
    return;
  }

  const result = await sendViaPigeon({
    workspace: job.workspace,
    to: job.contact,
    text: job.text,
    clientRef: job.client_ref,
  });

  const { messages } = await getCollections();
  const now = new Date();

  if (result.kind === 'ok') {
    const transitioned = await messages.findOneAndUpdate(
      { _id: job._id, status: 'queued' },
      {
        $set: {
          status: 'sent',
          pigeon_id: result.pigeonId,
          lease_owner: null,
          lease_expires_at: null,
          last_error: null,
          updated_at: now,
        },
      },
      { returnDocument: 'after' },
    );

    if (transitioned) {
      await emitWorkspaceEvent(job.workspace, 'message.status', {
        contact: job.contact,
        client_ref: job.client_ref,
        status: 'sent',
      });
    } else {
      // Status webhook (e.g. delivered) arrived while HTTP response was in flight.
      await messages.updateOne(
        { _id: job._id },
        { $set: { pigeon_id: result.pigeonId, lease_owner: null, lease_expires_at: null, updated_at: now } },
      );
    }
    return;
  }

  if (result.kind === 'rate_limited') {
    const waitMs = await setWorkspaceCooloff(job.workspace, result.retryAfterSec);
    await rescheduleJob(job._id, waitMs, '429_rate_limited');
    return;
  }

  if (result.kind === 'unavailable') {
    const attempt = job.attempt_count ?? 1;
    const backoff = Math.min(5000, 800 * Math.pow(2, Math.min(attempt - 1, 3))) + Math.floor(Math.random() * 400);
    await rescheduleJob(job._id, backoff, result.detail);
    return;
  }

  // Permanent 4xx error
  const failed = await messages.findOneAndUpdate(
    { _id: job._id, status: 'queued' },
    {
      $set: {
        status: 'failed',
        lease_owner: null,
        lease_expires_at: null,
        last_error: result.detail,
        updated_at: now,
      },
    },
    { returnDocument: 'after' },
  );
  if (failed) {
    await emitWorkspaceEvent(job.workspace, 'message.status', {
      contact: job.contact,
      client_ref: job.client_ref,
      status: 'failed',
    });
  }
}

let running = false;
let activeCount = 0;
let timer: NodeJS.Timeout | undefined;
let draining = false;

async function drainOnce(): Promise<void> {
  if (!running || draining) return;
  draining = true;
  try {
    while (running && activeCount < MAX_CONCURRENCY) {
      const job = await claimNextDueJob();
      if (!job) break;
      activeCount++;
      processJob(job)
        .catch((err) => console.error('outbox job error', err))
        .finally(() => {
          activeCount--;
          if (running) setImmediate(() => void drainOnce());
        });
    }
  } catch (err) {
    console.error('outbox poll error', err);
  } finally {
    draining = false;
  }
}

export function nudgeOutbox(): void {
  if (running) {
    setImmediate(() => void drainOnce());
  }
}

export function startOutboxWorker(): void {
  if (running) return;
  running = true;
  timer = setInterval(() => {
    void drainOnce();
  }, POLL_MS);
  timer.unref();
  void drainOnce();
}

export function stopOutboxWorker(): void {
  running = false;
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}

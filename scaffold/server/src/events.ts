import { getCollections } from './db.js';
import { getRedis } from './redis.js';

export function wsChannel(workspace: string): string {
  return `ws:${workspace}`;
}

/**
 * Allocate a strictly increasing per-workspace sequence number, persist the
 * event for `?after=<seq>` replay, and fan it out to all instances via Redis.
 */
export async function emitWorkspaceEvent(
  workspace: string,
  type: string,
  fields: Record<string, unknown>,
): Promise<number> {
  const { wsCounters, wsEvents } = await getCollections();
  const counter = await wsCounters.findOneAndUpdate(
    { _id: workspace },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  const seq = counter?.seq ?? 1;
  const frame: Record<string, unknown> = { seq, type, ...fields };

  await wsEvents.insertOne({
    workspace,
    seq,
    type,
    payload: frame,
    created_at: new Date(),
  });

  try {
    await getRedis().publish(wsChannel(workspace), JSON.stringify(frame));
  } catch (err) {
    // Non-fatal: event is persisted in MongoDB for replay on reconnect.
    console.error('redis publish failed', err);
  }

  return seq;
}

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const SERVER_DIR = path.resolve(import.meta.dirname, '..', '..');
const PORT = 4097;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = process.env.PIGEON_WEBHOOK_SECRET || 'whsec_pigeon_dev';
const GRADER_TOKEN = process.env.GRADER_TOKEN || 'grader-dev-token';
const GRADER_HEADERS = {
  'content-type': 'application/json',
  'x-grader-token': GRADER_TOKEN,
};

let serverProc: ChildProcess;

function signRaw(rawBody: string, t = Math.floor(Date.now() / 1000), secret = SECRET): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function postWebhook(rawBody: string, signature?: string, contentType = 'application/json'): Promise<Response> {
  const headers: Record<string, string> = {};
  if (contentType) headers['content-type'] = contentType;
  if (signature !== undefined) headers['x-pigeon-signature'] = signature;
  return fetch(`${BASE}/webhooks/pigeon`, { method: 'POST', headers, body: rawBody });
}

before(async () => {
  serverProc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER_DIR,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) break;
    } catch {
      // waiting
    }
    if (i === 39) throw new Error('Server did not become healthy');
    await new Promise((r) => setTimeout(r, 250));
  }

  const reset = await fetch(`${BASE}/__grader/reset`, { method: 'POST', headers: GRADER_HEADERS });
  assert.equal(reset.status, 200);
});

after(async () => {
  await fetch(`${BASE}/__grader/reset`, { method: 'POST', headers: GRADER_HEADERS }).catch(() => {});
  serverProc?.kill();
});

describe('Level 4 PIGEON.md & BRIEF.md contract rules', () => {
  it('rejects missing, malformed, forged, and >5min stale webhooks with 401', async () => {
    const payload = JSON.stringify({ id: 'evt_bad', type: 'message.inbound', workspace: 'ws_acme' });
    assert.equal((await postWebhook(payload, undefined)).status, 401);
    assert.equal((await postWebhook(payload, 'malformed')).status, 401);
    assert.equal((await postWebhook(payload, signRaw(payload, Math.floor(Date.now() / 1000), 'wrong'))).status, 401);
    assert.equal((await postWebhook(payload, signRaw(payload, Math.floor(Date.now() / 1000) - 305))).status, 401);
  });

  it('accepts valid signature up to 5 minutes old (290s) and returns 400 on unparseable JSON', async () => {
    const badJson = '{"broken": ';
    const badRes = await postWebhook(badJson, signRaw(badJson));
    assert.equal(badRes.status, 400);

    const nonObject = '[1, 2, 3]';
    assert.equal((await postWebhook(nonObject, signRaw(nonObject))).status, 400);

    const aged = JSON.stringify({
      id: 'evt_aged_ok',
      type: 'message.inbound',
      workspace: 'ws_acme',
      occurred_at: new Date().toISOString(),
      data: { message_id: 'pmsg_aged_1', from: '+14155550101', text: 'Delayed but valid' },
    });
    const agedRes = await postWebhook(aged, signRaw(aged, Math.floor(Date.now() / 1000) - 290));
    assert.equal(agedRes.status, 200);
  });

  it('returns 2xx and ignores unknown event type, unknown workspace, and status for unknown client_ref', async () => {
    const unknownType = JSON.stringify({ id: 'evt_unk_type', type: 'contact.updated', workspace: 'ws_acme', data: {} });
    assert.equal((await postWebhook(unknownType, signRaw(unknownType))).status, 200);

    const unknownWs = JSON.stringify({
      id: 'evt_unk_ws',
      type: 'message.inbound',
      workspace: 'ws_unknown',
      occurred_at: new Date().toISOString(),
      data: { message_id: 'pmsg_should_ignore', from: '+14155550199', text: 'Ignore me' },
    });
    assert.equal((await postWebhook(unknownWs, signRaw(unknownWs))).status, 200);

    const unknownRef = JSON.stringify({
      id: 'evt_unk_ref',
      type: 'message.status',
      workspace: 'ws_acme',
      occurred_at: new Date().toISOString(),
      data: { message_id: 'pm_never_sent', client_ref: 'never_sent_ref', status: 'delivered' },
    });
    assert.equal((await postWebhook(unknownRef, signRaw(unknownRef))).status, 200);

    const snap = await (await fetch(`${BASE}/__grader/snapshot`, { headers: GRADER_HEADERS })).json();
    assert.equal(snap.workspaces.ws_unknown, undefined);
    assert.equal(snap.workspaces.ws_acme.outbound.never_sent_ref, undefined);
  });

  it('orders out-of-order inbound messages by occurred_at and ignores status regressions', async () => {
    const t1 = '2026-12-04T10:00:01.000Z';
    const t2 = '2026-12-04T10:00:02.000Z';
    const later = JSON.stringify({
      id: 'evt_t2',
      type: 'message.inbound',
      workspace: 'ws_acme',
      occurred_at: t2,
      data: { message_id: 'pmsg_ord_2', from: '+14155550102', text: 'Second' },
    });
    const earlier = JSON.stringify({
      id: 'evt_t1',
      type: 'message.inbound',
      workspace: 'ws_acme',
      occurred_at: t1,
      data: { message_id: 'pmsg_ord_1', from: '+14155550102', text: 'First' },
    });

    assert.equal((await postWebhook(later, signRaw(later))).status, 200);
    assert.equal((await postWebhook(earlier, signRaw(earlier))).status, 200);
    assert.equal((await postWebhook(earlier, signRaw(earlier))).status, 200); // duplicate

    const snap = await (await fetch(`${BASE}/__grader/snapshot`, { headers: GRADER_HEADERS })).json();
    assert.deepEqual(snap.workspaces.ws_acme.contacts['+14155550102'].inbound, ['pmsg_ord_1', 'pmsg_ord_2']);
  });

  it('enforces grader token, reply validation/idempotency, and atomic claim rules', async () => {
    assert.equal((await fetch(`${BASE}/__grader/snapshot`)).status, 401);
    assert.equal((await fetch(`${BASE}/__grader/snapshot`, { headers: { 'x-grader-token': 'wrong' } })).status, 401);

    // Unknown workspace on reply -> 4xx
    const badWsReply = await fetch(`${BASE}/__grader/reply`, {
      method: 'POST',
      headers: GRADER_HEADERS,
      body: JSON.stringify({ workspace: 'ws_missing', contact: '+14155550103', text: 'hi', client_ref: 'ref_bad' }),
    });
    assert.ok(badWsReply.status >= 400 && badWsReply.status < 500);

    // Concurrent same-client_ref replies on unseen contact -> both 202
    const [r1, r2] = await Promise.all([
      fetch(`${BASE}/__grader/reply`, {
        method: 'POST',
        headers: GRADER_HEADERS,
        body: JSON.stringify({ workspace: 'ws_acme', contact: '+14155550104', text: 'Hello', client_ref: 'ref_dup_1' }),
      }),
      fetch(`${BASE}/__grader/reply`, {
        method: 'POST',
        headers: GRADER_HEADERS,
        body: JSON.stringify({ workspace: 'ws_acme', contact: '+14155550104', text: 'Hello', client_ref: 'ref_dup_1' }),
      }),
    ]);
    assert.equal(r1.status, 202);
    assert.equal(r2.status, 202);

    // Delivered webhook followed by late sent webhook -> stays delivered
    const deliv = JSON.stringify({
      id: 'evt_deliv_1',
      type: 'message.status',
      workspace: 'ws_acme',
      occurred_at: new Date().toISOString(),
      data: { message_id: 'pm_1', client_ref: 'ref_dup_1', status: 'delivered' },
    });
    const lateSent = JSON.stringify({
      id: 'evt_sent_1',
      type: 'message.status',
      workspace: 'ws_acme',
      occurred_at: new Date().toISOString(),
      data: { message_id: 'pm_1', client_ref: 'ref_dup_1', status: 'sent' },
    });
    assert.equal((await postWebhook(deliv, signRaw(deliv))).status, 200);
    assert.equal((await postWebhook(lateSent, signRaw(lateSent))).status, 200);

    const snap = await (await fetch(`${BASE}/__grader/snapshot`, { headers: GRADER_HEADERS })).json();
    assert.equal(snap.workspaces.ws_acme.outbound.ref_dup_1, 'delivered');

    // Concurrent same-agent claim on unseen contact -> both 200; other agent -> 409
    const [c1, c2] = await Promise.all([
      fetch(`${BASE}/__grader/claim`, {
        method: 'POST',
        headers: GRADER_HEADERS,
        body: JSON.stringify({ workspace: 'ws_globex', contact: '+442079460205', agent: 'opaque_agent_1' }),
      }),
      fetch(`${BASE}/__grader/claim`, {
        method: 'POST',
        headers: GRADER_HEADERS,
        body: JSON.stringify({ workspace: 'ws_globex', contact: '+442079460205', agent: 'opaque_agent_1' }),
      }),
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);

    const cOther = await fetch(`${BASE}/__grader/claim`, {
      method: 'POST',
      headers: GRADER_HEADERS,
      body: JSON.stringify({ workspace: 'ws_globex', contact: '+442079460205', agent: 'opaque_agent_2' }),
    });
    assert.equal(cOther.status, 409);
  });
});

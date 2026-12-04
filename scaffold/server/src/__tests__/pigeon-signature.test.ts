import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { verifyPigeonSignature } from '../pigeon.js';
import { canTransitionOutboundStatus } from '../services/inbox.js';
import { parseCookies } from '../services/oidc.js';

const SECRET = 'whsec_test_secret';

function sign(body: string | Buffer, t: number, secret = SECRET): string {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const mac = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${t}.`, 'utf8'), buf]))
    .digest('hex');
  return `t=${t},v1=${mac}`;
}

describe('verifyPigeonSignature', () => {
  const now = 1_795_000_000;
  const body = Buffer.from('{"id":"evt_1","type":"message.inbound","text":"Hi 🙏"}', 'utf8');

  it('accepts a valid signature at current timestamp', () => {
    const res = verifyPigeonSignature(sign(body, now), body, SECRET, now);
    assert.deepEqual(res, { ok: true, timestampSec: now });
  });

  it('accepts a valid signature up to 5 minutes (300s) old', () => {
    const res = verifyPigeonSignature(sign(body, now - 300), body, SECRET, now);
    assert.deepEqual(res, { ok: true, timestampSec: now - 300 });
  });

  it('rejects missing or malformed signature headers', () => {
    assert.deepEqual(verifyPigeonSignature(undefined, body, SECRET, now), {
      ok: false,
      reason: 'missing_header',
    });
    assert.deepEqual(verifyPigeonSignature('t=abc,v1=1234', body, SECRET, now), {
      ok: false,
      reason: 'malformed_header',
    });
    assert.deepEqual(verifyPigeonSignature(`t=${now},v1=deadbeef`, body, SECRET, now), {
      ok: false,
      reason: 'malformed_header',
    });
  });

  it('rejects forged signatures and modified raw bytes', () => {
    const wrongSecret = verifyPigeonSignature(sign(body, now, 'wrong_secret'), body, SECRET, now);
    assert.deepEqual(wrongSecret, { ok: false, reason: 'invalid_signature' });

    const validHeader = sign(body, now);
    const modifiedBody = Buffer.from(`${body.toString('utf8')} `, 'utf8');
    assert.deepEqual(verifyPigeonSignature(validHeader, modifiedBody, SECRET, now), {
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects timestamps older than 5 minutes (301s) or >5 minutes in future', () => {
    assert.deepEqual(verifyPigeonSignature(sign(body, now - 301), body, SECRET, now), {
      ok: false,
      reason: 'stale_timestamp',
    });
    assert.deepEqual(verifyPigeonSignature(sign(body, now + 301), body, SECRET, now), {
      ok: false,
      reason: 'stale_timestamp',
    });
  });
});

describe('canTransitionOutboundStatus', () => {
  it('allows monotonic forward transitions only', () => {
    assert.equal(canTransitionOutboundStatus('queued', 'sent'), true);
    assert.equal(canTransitionOutboundStatus('queued', 'delivered'), true);
    assert.equal(canTransitionOutboundStatus('queued', 'failed'), true);
    assert.equal(canTransitionOutboundStatus('sent', 'delivered'), true);
    assert.equal(canTransitionOutboundStatus('sent', 'failed'), true);

    // Must not regress or re-transition
    assert.equal(canTransitionOutboundStatus('delivered', 'sent'), false);
    assert.equal(canTransitionOutboundStatus('failed', 'sent'), false);
    assert.equal(canTransitionOutboundStatus('delivered', 'delivered'), false);
    assert.equal(canTransitionOutboundStatus('sent', 'sent'), false);
    assert.equal(canTransitionOutboundStatus('delivered', 'failed'), false);
  });
});

describe('parseCookies', () => {
  it('parses cookie headers including values with equals signs', () => {
    const parsed = parseCookies('a=1; sb_session=abc==; other=hello%20world');
    assert.equal(parsed.a, '1');
    assert.equal(parsed.sb_session, 'abc==');
    assert.equal(parsed.other, 'hello world');
  });
});

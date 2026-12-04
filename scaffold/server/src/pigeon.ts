import crypto from 'node:crypto';
import { config } from './config.js';

export type SignatureCheckResult =
  | { ok: true; timestampSec: number }
  | { ok: false; reason: 'missing_header' | 'malformed_header' | 'invalid_signature' | 'stale_timestamp' };

const MAX_AGE_SECONDS = 300; // 5 minutes per PIGEON.md

/**
 * Verify `x-pigeon-signature: t=<unix>,v1=<hex>` against the raw request body
 * and enforce the 5-minute replay window.
 */
export function verifyPigeonSignature(
  headerValue: string | undefined,
  rawBody: Buffer,
  secret = config.pigeon.webhookSecret,
  nowSec = Math.floor(Date.now() / 1000),
): SignatureCheckResult {
  if (!headerValue || typeof headerValue !== 'string') {
    return { ok: false, reason: 'missing_header' };
  }

  let timestampStr: string | undefined;
  let v1Hex: string | undefined;

  for (const part of headerValue.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key === 't') timestampStr = val;
    else if (key === 'v1') v1Hex = val;
  }

  if (!timestampStr || !v1Hex || !/^\d+$/.test(timestampStr) || !/^[0-9a-fA-F]{64}$/.test(v1Hex)) {
    return { ok: false, reason: 'malformed_header' };
  }

  const timestampSec = Number(timestampStr);
  if (!Number.isSafeInteger(timestampSec)) {
    return { ok: false, reason: 'malformed_header' };
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestampStr}.`, 'utf8'), rawBody]))
    .digest();
  const provided = Buffer.from(v1Hex, 'hex');

  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  if (Math.abs(nowSec - timestampSec) > MAX_AGE_SECONDS) {
    return { ok: false, reason: 'stale_timestamp' };
  }

  return { ok: true, timestampSec };
}

export type PigeonSendResult =
  | { kind: 'ok'; pigeonId: string }
  | { kind: 'rate_limited'; retryAfterSec: number }
  | { kind: 'unavailable'; detail: string }
  | { kind: 'permanent_error'; status: number; detail: string };

/**
 * Send an outbound message via Pigeon with Idempotency-Key and bounded timeout.
 */
export async function sendViaPigeon(params: {
  workspace: string;
  to: string;
  text: string;
  clientRef: string;
  timeoutMs?: number;
}): Promise<PigeonSendResult> {
  const apiKey = config.pigeon.apiKeys[params.workspace];
  if (!apiKey) {
    return { kind: 'permanent_error', status: 400, detail: `unknown workspace ${params.workspace}` };
  }

  const idempotencyKey = `${params.workspace}:${params.clientRef}`;

  let res: Response;
  try {
    res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        to: params.to,
        text: params.text,
        client_ref: params.clientRef,
      }),
      signal: AbortSignal.timeout(params.timeoutMs ?? 6500),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: 'unavailable', detail: msg };
  }

  if (res.status === 429) {
    const retryAfterRaw = res.headers.get('retry-after');
    const parsed = retryAfterRaw ? Number(retryAfterRaw) : NaN;
    const retryAfterSec = Number.isFinite(parsed) && parsed > 0 ? parsed : 2;
    return { kind: 'rate_limited', retryAfterSec };
  }

  if (res.status >= 500) {
    const txt = await res.text().catch(() => '');
    return { kind: 'unavailable', detail: `pigeon ${res.status}: ${txt.slice(0, 120)}` };
  }

  if (res.status >= 400) {
    const txt = await res.text().catch(() => '');
    return { kind: 'permanent_error', status: res.status, detail: txt.slice(0, 200) };
  }

  const json = (await res.json().catch(() => null)) as { id?: string } | null;
  if (!json?.id) {
    return { kind: 'unavailable', detail: 'missing id in pigeon 200 response' };
  }
  return { kind: 'ok', pigeonId: json.id };
}

import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from '../config.js';
import { getRedis } from '../redis.js';

export interface WorkspaceMembership {
  id: string;
  role: 'admin' | 'agent' | string;
}

export interface SessionUser {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
}

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
}

interface JwkKey extends crypto.JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export const SESSION_COOKIE_NAME = 'sb_session';
const PKCE_TTL_SECONDS = 600;
const SESSION_TTL_SECONDS = 86400;

let cachedDiscovery: OidcDiscovery | null = null;
const jwkCache = new Map<string, crypto.KeyObject>();

async function getDiscovery(): Promise<OidcDiscovery> {
  if (cachedDiscovery) return cachedDiscovery;
  const res = await fetch(`${config.oidc.issuer}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`OIDC discovery failed with ${res.status}`);
  }
  cachedDiscovery = (await res.json()) as OidcDiscovery;
  return cachedDiscovery;
}

async function getSigningKey(jwksUri: string, kid: string | undefined): Promise<crypto.KeyObject> {
  if (kid && jwkCache.has(kid)) {
    return jwkCache.get(kid)!;
  }

  const res = await fetch(jwksUri, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(`JWKS fetch failed with ${res.status}`);
  }
  const body = (await res.json()) as { keys?: JwkKey[] };
  const keys = body.keys ?? [];
  for (const k of keys) {
    if (k.kid) {
      jwkCache.set(k.kid, crypto.createPublicKey({ key: k, format: 'jwk' }));
    }
  }

  if (kid && jwkCache.has(kid)) {
    return jwkCache.get(kid)!;
  }
  if (!kid && keys.length > 0) {
    return crypto.createPublicKey({ key: keys[0], format: 'jwk' });
  }
  throw new Error(`No matching JWK found for kid=${kid ?? 'none'}`);
}

async function verifyIdToken(idToken: string, expectedNonce: string): Promise<SessionUser> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed id_token');
  }
  const [headerB64, payloadB64, sigB64] = parts;

  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
    alg?: string;
    kid?: string;
  };
  if (header.alg !== 'RS256') {
    throw new Error(`Unsupported id_token alg: ${header.alg}`);
  }

  const discovery = await getDiscovery();
  const key = await getSigningKey(discovery.jwks_uri, header.kid);
  const validSig = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerB64}.${payloadB64}`),
    key,
    Buffer.from(sigB64, 'base64url'),
  );
  if (!validSig) {
    throw new Error('Invalid id_token signature');
  }

  const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
    iss?: string;
    aud?: string | string[];
    sub?: string;
    exp?: number;
    nonce?: string;
    name?: string;
    email?: string;
    workspaces?: WorkspaceMembership[];
  };

  if (claims.iss !== discovery.issuer) {
    throw new Error('id_token issuer mismatch');
  }
  const audMatch = Array.isArray(claims.aud)
    ? claims.aud.includes(config.oidc.clientId)
    : claims.aud === config.oidc.clientId;
  if (!audMatch) {
    throw new Error('id_token audience mismatch');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) {
    throw new Error('id_token expired');
  }
  if (claims.nonce !== expectedNonce) {
    throw new Error('id_token nonce mismatch');
  }
  if (!claims.sub || !Array.isArray(claims.workspaces)) {
    throw new Error('id_token missing required claims');
  }

  return {
    sub: claims.sub,
    name: claims.name ?? claims.sub,
    email: claims.email ?? '',
    workspaces: claims.workspaces,
  };
}

export async function createLoginRedirectUrl(): Promise<string> {
  const discovery = await getDiscovery();
  const state = crypto.randomBytes(16).toString('hex');
  const nonce = crypto.randomBytes(16).toString('hex');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  await getRedis().set(
    `pkce:${state}`,
    JSON.stringify({ codeVerifier, nonce, redirectUri: config.oidc.redirectUri }),
    'EX',
    PKCE_TTL_SECONDS,
  );

  const authUrl = new URL(discovery.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', config.oidc.clientId);
  authUrl.searchParams.set('redirect_uri', config.oidc.redirectUri);
  authUrl.searchParams.set('scope', 'openid profile email');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return authUrl.toString();
}

export async function completeOidcCallback(code: string, state: string): Promise<string> {
  const redis = getRedis();
  const rawPkce = await redis.getdel(`pkce:${state}`);
  if (!rawPkce) {
    throw new Error('Invalid or expired login state');
  }
  const pkce = JSON.parse(rawPkce) as { codeVerifier: string; nonce: string; redirectUri: string };

  const discovery = await getDiscovery();
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: pkce.redirectUri,
    client_id: config.oidc.clientId,
    client_secret: config.oidc.clientSecret,
    code_verifier: pkce.codeVerifier,
  });

  const tokenRes = await fetch(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(5000),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => '');
    throw new Error(`Token exchange failed (${tokenRes.status}): ${errText.slice(0, 160)}`);
  }

  const tokenBody = (await tokenRes.json()) as { id_token?: string };
  if (!tokenBody.id_token) {
    throw new Error('Missing id_token in token response');
  }

  const user = await verifyIdToken(tokenBody.id_token, pkce.nonce);
  const sessionId = crypto.randomBytes(24).toString('base64url');
  await redis.set(`sess:${sessionId}`, JSON.stringify(user), 'EX', SESSION_TTL_SECONDS);

  return sessionId;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

export async function getSessionFromCookieHeader(cookieHeader: string | undefined): Promise<SessionUser | null> {
  const cookies = parseCookies(cookieHeader);
  const sid = cookies[SESSION_COOKIE_NAME];
  if (!sid) return null;

  const raw = await getRedis().get(`sess:${sid}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SessionUser;
  } catch {
    return null;
  }
}

export async function deleteSessionFromCookieHeader(cookieHeader: string | undefined): Promise<void> {
  const cookies = parseCookies(cookieHeader);
  const sid = cookies[SESSION_COOKIE_NAME];
  if (sid) {
    await getRedis().del(`sess:${sid}`);
  }
}

export interface AuthenticatedRequest extends Request {
  user?: SessionUser;
}

export async function requireSession(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await getSessionFromCookieHeader(req.headers.cookie);
    if (!user) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    req.user = user;
    next();
  } catch (err) {
    console.error('session auth error', err);
    res.status(500).json({ error: 'internal error' });
  }
}

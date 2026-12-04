import express, { type Router } from 'express';
import { config } from '../config.js';
import {
  completeOidcCallback,
  createLoginRedirectUrl,
  deleteSessionFromCookieHeader,
  SESSION_COOKIE_NAME,
} from '../services/oidc.js';

export function createAuthRouter(): Router {
  const router = express.Router();

  router.get('/login', async (_req, res) => {
    try {
      const url = await createLoginRedirectUrl();
      res.redirect(302, url);
    } catch (err) {
      console.error('auth login error', err);
      res.status(502).json({ error: 'failed to initiate login' });
    }
  });

  router.get('/callback', async (req, res) => {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state) {
        res.status(400).json({ error: 'missing code or state' });
        return;
      }

      const sessionId = await completeOidcCallback(code, state);
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 86400 * 1000,
      });
      res.redirect(302, config.webOrigin);
    } catch (err) {
      console.error('auth callback error', err);
      res.status(401).json({ error: err instanceof Error ? err.message : 'callback failed' });
    }
  });

  router.post('/logout', async (req, res) => {
    try {
      await deleteSessionFromCookieHeader(req.headers.cookie);
      res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
      res.status(200).json({ ok: true });
    } catch (err) {
      console.error('auth logout error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  return router;
}

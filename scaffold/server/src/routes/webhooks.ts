import express, { type Router } from 'express';
import { verifyPigeonSignature } from '../pigeon.js';
import { handlePigeonWebhook } from '../services/inbox.js';

export function createWebhookRouter(): Router {
  const router = express.Router();

  router.post(
    '/pigeon',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req, res) => {
      try {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');

        const sig = verifyPigeonSignature(req.header('x-pigeon-signature'), rawBody);
        if (!sig.ok) {
          res.status(401).json({ error: sig.reason });
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          res.status(400).json({ error: 'invalid json' });
          return;
        }

        const result = await handlePigeonWebhook(parsed);
        res.status(result.statusCode).json(result.body);
      } catch (err) {
        console.error('webhook error', err);
        res.status(500).json({ error: 'internal error' });
      }
    },
  );

  return router;
}

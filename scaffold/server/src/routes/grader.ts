import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { config } from '../config.js';
import { claimConversation, enqueueOutboundReply, getSnapshot, resetAllData } from '../services/inbox.js';
import { nudgeOutbox } from '../services/outbox.js';

function requireGraderToken(req: Request, res: Response, next: NextFunction): void {
  const provided = req.header('x-grader-token');
  if (!provided) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const expectedBuf = Buffer.from(config.graderToken, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  next();
}

export function createGraderRouter(): Router {
  const router = express.Router();
  router.use(requireGraderToken);
  router.use(express.json({ limit: '1mb' }));

  router.post('/reset', async (_req, res) => {
    try {
      await resetAllData();
      res.status(200).json({ ok: true });
    } catch (err) {
      console.error('grader reset error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.get('/snapshot', async (_req, res) => {
    try {
      const snap = await getSnapshot();
      res.status(200).json(snap);
    } catch (err) {
      console.error('grader snapshot error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.post('/reply', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        workspace?: unknown;
        contact?: unknown;
        text?: unknown;
        client_ref?: unknown;
      };
      const result = await enqueueOutboundReply({
        workspace: body.workspace,
        contact: body.contact,
        text: body.text,
        client_ref: body.client_ref,
      });

      if (!result.ok) {
        res.status(result.statusCode).json({ error: result.error });
        return;
      }

      nudgeOutbox();
      res.status(202).json({
        ok: true,
        client_ref: result.message.client_ref,
        status: result.message.status,
      });
    } catch (err) {
      console.error('grader reply error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.post('/claim', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        workspace?: unknown;
        contact?: unknown;
        agent?: unknown;
      };
      const result = await claimConversation({
        workspace: body.workspace,
        contact: body.contact,
        agent: body.agent,
      });

      if (!result.ok) {
        res.status(result.statusCode).json({ error: result.error });
        return;
      }

      res.status(200).json({
        ok: true,
        workspace: result.conversation.workspace,
        contact: result.conversation.contact,
        assignee: result.conversation.assignee,
      });
    } catch (err) {
      console.error('grader claim error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  return router;
}

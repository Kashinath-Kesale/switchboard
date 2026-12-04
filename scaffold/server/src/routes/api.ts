import crypto from 'node:crypto';
import express, { type Response, type Router } from 'express';
import {
  claimConversation,
  enqueueOutboundReply,
  getConversationThread,
  isKnownWorkspace,
  listConversations,
  releaseConversation,
  updateConversationStatus,
} from '../services/inbox.js';
import {
  type AuthenticatedRequest,
  type WorkspaceMembership,
  requireSession,
} from '../services/oidc.js';
import { nudgeOutbox } from '../services/outbox.js';

function getWorkspaceAccess(
  req: AuthenticatedRequest,
  res: Response,
): { workspace: string; membership: WorkspaceMembership } | null {
  const workspace = typeof req.query.workspace === 'string' ? req.query.workspace.trim() : '';
  if (!workspace) {
    res.status(400).json({ error: 'workspace query parameter is required' });
    return null;
  }

  const membership = req.user?.workspaces.find((w) => w.id === workspace);
  if (!membership) {
    res.status(403).json({ error: 'forbidden: not a member of workspace' });
    return null;
  }

  if (!isKnownWorkspace(workspace)) {
    res.status(404).json({ error: 'unknown workspace' });
    return null;
  }

  return { workspace, membership };
}

export function createApiRouter(): Router {
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));
  router.use(requireSession);

  router.get('/me', (req: AuthenticatedRequest, res) => {
    res.json({
      sub: req.user!.sub,
      name: req.user!.name,
      email: req.user!.email,
      workspaces: req.user!.workspaces,
    });
  });

  router.get('/conversations', async (req: AuthenticatedRequest, res) => {
    try {
      const access = getWorkspaceAccess(req, res);
      if (!access) return;

      const rawStatus = typeof req.query.status === 'string' ? req.query.status : 'all';
      const status = rawStatus === 'open' || rawStatus === 'closed' ? rawStatus : 'all';
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 25;
      const offset = typeof req.query.offset === 'string' ? Number(req.query.offset) : 0;

      const result = await listConversations({
        workspace: access.workspace,
        status,
        limit: Number.isFinite(limit) ? limit : 25,
        offset: Number.isFinite(offset) ? offset : 0,
      });
      res.json(result);
    } catch (err) {
      console.error('list conversations error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.get('/conversations/:contact/messages', async (req: AuthenticatedRequest, res) => {
    try {
      const access = getWorkspaceAccess(req, res);
      if (!access) return;

      const contact = decodeURIComponent(req.params.contact);
      const thread = await getConversationThread(access.workspace, contact);
      res.json(thread);
    } catch (err) {
      console.error('get thread error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.post('/conversations/:contact/claim', async (req: AuthenticatedRequest, res) => {
    try {
      const access = getWorkspaceAccess(req, res);
      if (!access) return;

      const contact = decodeURIComponent(req.params.contact);
      const result = await claimConversation({
        workspace: access.workspace,
        contact,
        agent: req.user!.sub,
      });
      if (!result.ok) {
        res.status(result.statusCode).json({ error: result.error });
        return;
      }
      res.json({
        ok: true,
        workspace: result.conversation.workspace,
        contact: result.conversation.contact,
        assignee: result.conversation.assignee,
      });
    } catch (err) {
      console.error('claim error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.post('/conversations/:contact/release', async (req: AuthenticatedRequest, res) => {
    try {
      const access = getWorkspaceAccess(req, res);
      if (!access) return;

      const contact = decodeURIComponent(req.params.contact);
      const result = await releaseConversation({
        workspace: access.workspace,
        contact,
        agent: req.user!.sub,
        isAdmin: access.membership.role === 'admin',
      });
      if (!result.ok) {
        res.status(result.statusCode).json({ error: result.error });
        return;
      }
      res.json({ ok: true, assignee: null });
    } catch (err) {
      console.error('release error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.post('/conversations/:contact/status', async (req: AuthenticatedRequest, res) => {
    try {
      const access = getWorkspaceAccess(req, res);
      if (!access) return;

      const body = (req.body ?? {}) as { status?: unknown };
      if (body.status !== 'open' && body.status !== 'closed') {
        res.status(400).json({ error: 'status must be open or closed' });
        return;
      }

      const contact = decodeURIComponent(req.params.contact);
      const result = await updateConversationStatus({
        workspace: access.workspace,
        contact,
        status: body.status,
      });
      if (!result.ok) {
        res.status(result.statusCode).json({ error: result.error });
        return;
      }
      res.json({ ok: true, status: body.status });
    } catch (err) {
      console.error('status update error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.post('/conversations/:contact/reply', async (req: AuthenticatedRequest, res) => {
    try {
      const access = getWorkspaceAccess(req, res);
      if (!access) return;

      const body = (req.body ?? {}) as { text?: unknown; client_ref?: unknown };
      const contact = decodeURIComponent(req.params.contact);
      const clientRef =
        typeof body.client_ref === 'string' && body.client_ref.trim()
          ? body.client_ref.trim()
          : `ui_${crypto.randomUUID()}`;

      const result = await enqueueOutboundReply({
        workspace: access.workspace,
        contact,
        text: body.text,
        client_ref: clientRef,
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
      console.error('api reply error', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  return router;
}

import { config } from '../config.js';
import { getCollections, type ConversationDoc, type MessageDoc, type OutboundStatus } from '../db.js';
import { emitWorkspaceEvent } from '../events.js';
import { getRedis } from '../redis.js';

export function isKnownWorkspace(workspace: unknown): workspace is string {
  return typeof workspace === 'string' && Object.prototype.hasOwnProperty.call(config.pigeon.apiKeys, workspace);
}

export function canTransitionOutboundStatus(current: OutboundStatus, next: OutboundStatus): boolean {
  if (next === 'sent') return current === 'queued';
  if (next === 'delivered' || next === 'failed') return current === 'queued' || current === 'sent';
  return false;
}

function isMongoDuplicateError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

async function ensureConversation(workspace: string, contact: string, activityAt: Date, preview?: string): Promise<void> {
  const { conversations } = await getCollections();
  const now = new Date();
  try {
    await conversations.updateOne(
      { workspace, contact },
      {
        $setOnInsert: {
          workspace,
          contact,
          assignee: null,
          status: 'open',
          last_activity_at: activityAt,
          last_message_preview: preview ?? null,
          created_at: now,
          updated_at: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    if (!isMongoDuplicateError(err)) throw err;
  }

  if (preview !== undefined) {
    await conversations.updateOne(
      { workspace, contact, last_activity_at: { $lte: activityAt } },
      { $set: { last_activity_at: activityAt, last_message_preview: preview, updated_at: now } },
    );
  }
}

export type WebhookProcessResult =
  | { statusCode: 200; body: Record<string, unknown> }
  | { statusCode: 400; body: Record<string, unknown> };

export async function handlePigeonWebhook(payload: unknown): Promise<WebhookProcessResult> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { statusCode: 400, body: { error: 'invalid payload' } };
  }

  const evt = payload as {
    id?: unknown;
    type?: unknown;
    workspace?: unknown;
    occurred_at?: unknown;
    data?: unknown;
  };

  if (typeof evt.type !== 'string') {
    return { statusCode: 400, body: { error: 'missing event type' } };
  }

  if (!isKnownWorkspace(evt.workspace)) {
    // Per PIGEON.md: valid signature for an unknown workspace -> 2xx and ignore
    return { statusCode: 200, body: { ok: true, ignored: 'unknown_workspace' } };
  }

  const workspace = evt.workspace;

  if (evt.type === 'message.inbound') {
    if (!evt.data || typeof evt.data !== 'object') {
      return { statusCode: 400, body: { error: 'missing inbound data' } };
    }
    const data = evt.data as { message_id?: unknown; from?: unknown; text?: unknown };
    if (typeof data.message_id !== 'string' || typeof data.from !== 'string' || typeof data.text !== 'string') {
      return { statusCode: 400, body: { error: 'invalid inbound fields' } };
    }

    const occurredAt = typeof evt.occurred_at === 'string' ? new Date(evt.occurred_at) : new Date();
    if (Number.isNaN(occurredAt.getTime())) {
      return { statusCode: 400, body: { error: 'invalid occurred_at' } };
    }

    await ensureConversation(workspace, data.from, occurredAt, data.text);

    const { messages } = await getCollections();
    const now = new Date();
    try {
      await messages.insertOne({
        workspace,
        contact: data.from,
        direction: 'inbound',
        text: data.text,
        pigeon_message_id: data.message_id,
        event_id: typeof evt.id === 'string' ? evt.id : undefined,
        occurred_at: occurredAt,
        created_at: now,
        updated_at: now,
      });
    } catch (err) {
      if (isMongoDuplicateError(err)) {
        return { statusCode: 200, body: { ok: true, duplicate: true } };
      }
      throw err;
    }

    await emitWorkspaceEvent(workspace, 'message.inbound', {
      contact: data.from,
      message_id: data.message_id,
      text: data.text,
      occurred_at: occurredAt.toISOString(),
    });

    return { statusCode: 200, body: { ok: true } };
  }

  if (evt.type === 'message.status') {
    if (!evt.data || typeof evt.data !== 'object') {
      return { statusCode: 400, body: { error: 'missing status data' } };
    }
    const data = evt.data as { message_id?: unknown; client_ref?: unknown; status?: unknown };
    if (typeof data.client_ref !== 'string' || typeof data.status !== 'string') {
      // If a status webhook has no client_ref, ignore safely with 2xx
      return { statusCode: 200, body: { ok: true, ignored: 'missing_client_ref' } };
    }

    const nextStatus = data.status;
    if (nextStatus !== 'sent' && nextStatus !== 'delivered' && nextStatus !== 'failed') {
      return { statusCode: 200, body: { ok: true, ignored: 'unknown_status' } };
    }

    const allowedPrevious: OutboundStatus[] = (['queued', 'sent', 'delivered', 'failed'] as OutboundStatus[]).filter(
      (prev) => canTransitionOutboundStatus(prev, nextStatus),
    );

    const { messages } = await getCollections();
    const now = new Date();
    const updated = await messages.findOneAndUpdate(
      {
        workspace,
        direction: 'outbound',
        client_ref: data.client_ref,
        status: { $in: allowedPrevious },
      },
      {
        $set: {
          status: nextStatus,
          ...(typeof data.message_id === 'string' ? { pigeon_id: data.message_id } : {}),
          ...(nextStatus !== 'sent' ? { lease_owner: null, lease_expires_at: null } : {}),
          updated_at: now,
        },
      },
      { returnDocument: 'after' },
    );

    if (!updated) {
      // Unknown client_ref, duplicate webhook, or already at a higher terminal status
      return { statusCode: 200, body: { ok: true, ignored: 'no_transition' } };
    }

    await emitWorkspaceEvent(workspace, 'message.status', {
      contact: updated.contact,
      client_ref: data.client_ref,
      status: nextStatus,
    });

    return { statusCode: 200, body: { ok: true } };
  }

  // Per PIGEON.md: unknown event type with valid signature -> 2xx and ignore
  return { statusCode: 200, body: { ok: true, ignored: 'unknown_type' } };
}

export type EnqueueReplyResult =
  | { ok: true; statusCode: 202; message: MessageDoc }
  | { ok: false; statusCode: 400; error: string };

export async function enqueueOutboundReply(params: {
  workspace: unknown;
  contact: unknown;
  text: unknown;
  client_ref: unknown;
}): Promise<EnqueueReplyResult> {
  if (!isKnownWorkspace(params.workspace)) {
    return { ok: false, statusCode: 400, error: 'unknown workspace' };
  }
  if (typeof params.contact !== 'string' || !params.contact.trim()) {
    return { ok: false, statusCode: 400, error: 'contact is required' };
  }
  if (typeof params.text !== 'string' || !params.text.trim()) {
    return { ok: false, statusCode: 400, error: 'text is required' };
  }
  if (typeof params.client_ref !== 'string' || !params.client_ref.trim()) {
    return { ok: false, statusCode: 400, error: 'client_ref is required' };
  }

  const workspace = params.workspace;
  const contact = params.contact.trim();
  const text = params.text;
  const clientRef = params.client_ref.trim();
  const now = new Date();

  await ensureConversation(workspace, contact, now, text);

  const { messages } = await getCollections();
  let doc: MessageDoc | null = null;
  try {
    doc = await messages.findOneAndUpdate(
      { workspace, direction: 'outbound', client_ref: clientRef },
      {
        $setOnInsert: {
          workspace,
          contact,
          direction: 'outbound',
          text,
          client_ref: clientRef,
          status: 'queued',
          pigeon_id: null,
          attempt_count: 0,
          next_attempt_at: now,
          lease_owner: null,
          lease_expires_at: null,
          occurred_at: now,
          created_at: now,
          updated_at: now,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
  } catch (err) {
    if (!isMongoDuplicateError(err)) throw err;
    doc = await messages.findOne({ workspace, direction: 'outbound', client_ref: clientRef });
  }

  if (!doc) {
    throw new Error('failed to persist outbound reply');
  }

  return { ok: true, statusCode: 202, message: doc };
}

export type ClaimResult =
  | { ok: true; statusCode: 200; conversation: ConversationDoc }
  | { ok: false; statusCode: 400 | 409; error: string };

export async function claimConversation(params: {
  workspace: unknown;
  contact: unknown;
  agent: unknown;
}): Promise<ClaimResult> {
  if (!isKnownWorkspace(params.workspace)) {
    return { ok: false, statusCode: 400, error: 'unknown workspace' };
  }
  if (typeof params.contact !== 'string' || !params.contact.trim()) {
    return { ok: false, statusCode: 400, error: 'contact is required' };
  }
  if (typeof params.agent !== 'string' || !params.agent.trim()) {
    return { ok: false, statusCode: 400, error: 'agent is required' };
  }

  const workspace = params.workspace;
  const contact = params.contact.trim();
  const agent = params.agent.trim();
  const now = new Date();

  const { conversations } = await getCollections();
  let before: ConversationDoc | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      before = await conversations.findOneAndUpdate(
        {
          workspace,
          contact,
          $or: [{ assignee: null }, { assignee: agent }],
        },
        {
          $set: { assignee: agent, updated_at: now },
          $setOnInsert: {
            workspace,
            contact,
            status: 'open',
            last_activity_at: now,
            last_message_preview: null,
            created_at: now,
          },
        },
        { upsert: true, returnDocument: 'before' },
      );
      break;
    } catch (err) {
      if (!isMongoDuplicateError(err)) throw err;
      const current = await conversations.findOne({ workspace, contact });
      if (current && current.assignee === agent) {
        return { ok: true, statusCode: 200, conversation: current };
      }
      if (current && current.assignee === null && attempt === 0) {
        continue;
      }
      return { ok: false, statusCode: 409, error: 'conversation held by another agent' };
    }
  }

  const after = await conversations.findOne({ workspace, contact });
  if (!after) {
    throw new Error('claimed conversation missing');
  }

  if (!before || before.assignee !== agent) {
    await emitWorkspaceEvent(workspace, 'conversation.assigned', {
      contact,
      assignee: agent,
    });
  }

  return { ok: true, statusCode: 200, conversation: after };
}

export async function getSnapshot() {
  const { conversations, messages } = await getCollections();
  const [convs, msgs] = await Promise.all([
    conversations.find({}).toArray(),
    messages.find({}).sort({ occurred_at: 1, pigeon_message_id: 1 }).toArray(),
  ]);

  const workspaces: Record<
    string,
    {
      contacts: Record<string, { inbound: string[]; assignee: string | null }>;
      outbound: Record<string, string>;
    }
  > = {};

  const ensureWs = (ws: string) => {
    if (!workspaces[ws]) {
      workspaces[ws] = { contacts: {}, outbound: {} };
    }
    return workspaces[ws];
  };

  for (const c of convs) {
    const ws = ensureWs(c.workspace);
    ws.contacts[c.contact] = {
      inbound: [],
      assignee: c.assignee ?? null,
    };
  }

  for (const m of msgs) {
    const ws = ensureWs(m.workspace);
    if (m.direction === 'inbound' && m.pigeon_message_id) {
      if (!ws.contacts[m.contact]) {
        ws.contacts[m.contact] = { inbound: [], assignee: null };
      }
      ws.contacts[m.contact].inbound.push(m.pigeon_message_id);
    } else if (m.direction === 'outbound' && m.client_ref && m.status) {
      ws.outbound[m.client_ref] = m.status;
    }
  }

  return { workspaces };
}

export async function resetAllData(): Promise<void> {
  const { conversations, messages, wsCounters, wsEvents } = await getCollections();
  await Promise.all([
    conversations.deleteMany({}),
    messages.deleteMany({}),
    wsCounters.deleteMany({}),
    wsEvents.deleteMany({}),
  ]);

  const redis = getRedis();
  const keys = await redis.keys('pigeon:*');
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

export async function listConversations(params: {
  workspace: string;
  status?: 'open' | 'closed' | 'all';
  limit?: number;
  offset?: number;
}) {
  const { conversations } = await getCollections();
  const limit = Math.max(1, Math.min(100, params.limit ?? 25));
  const offset = Math.max(0, params.offset ?? 0);

  const filter: Record<string, unknown> = { workspace: params.workspace };
  if (params.status === 'open' || params.status === 'closed') {
    filter.status = params.status;
  }

  const rows = await conversations
    .find(filter)
    .sort({ last_activity_at: -1, contact: 1 })
    .skip(offset)
    .limit(limit + 1)
    .toArray();

  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map((c) => ({
    workspace: c.workspace,
    contact: c.contact,
    assignee: c.assignee ?? null,
    status: c.status,
    last_activity_at: c.last_activity_at.toISOString(),
    last_message_preview: c.last_message_preview ?? null,
  }));

  return {
    conversations: items,
    hasMore,
    nextOffset: hasMore ? offset + limit : null,
  };
}

export async function getConversationThread(workspace: string, contact: string) {
  const { conversations, messages } = await getCollections();
  const [conversation, msgDocs] = await Promise.all([
    conversations.findOne({ workspace, contact }),
    messages
      .find({ workspace, contact })
      .sort({ occurred_at: 1, pigeon_message_id: 1, created_at: 1 })
      .toArray(),
  ]);

  return {
    conversation: conversation
      ? {
          workspace: conversation.workspace,
          contact: conversation.contact,
          assignee: conversation.assignee ?? null,
          status: conversation.status,
          last_activity_at: conversation.last_activity_at.toISOString(),
          last_message_preview: conversation.last_message_preview ?? null,
        }
      : null,
    messages: msgDocs.map((m) => ({
      id: m._id?.toString() ?? m.pigeon_message_id ?? m.client_ref ?? '',
      workspace: m.workspace,
      contact: m.contact,
      direction: m.direction,
      text: m.text,
      status: m.status ?? null,
      client_ref: m.client_ref ?? null,
      pigeon_message_id: m.pigeon_message_id ?? null,
      occurred_at: m.occurred_at.toISOString(),
    })),
  };
}

export async function releaseConversation(params: {
  workspace: string;
  contact: string;
  agent: string;
  isAdmin: boolean;
}): Promise<{ ok: true; statusCode: 200 } | { ok: false; statusCode: 404 | 409; error: string }> {
  const { conversations } = await getCollections();
  const now = new Date();
  const filter: Record<string, unknown> = { workspace: params.workspace, contact: params.contact };
  if (!params.isAdmin) {
    filter.$or = [{ assignee: params.agent }, { assignee: null }];
  }

  const before = await conversations.findOneAndUpdate(
    filter,
    { $set: { assignee: null, updated_at: now } },
    { returnDocument: 'before' },
  );

  if (!before) {
    const existing = await conversations.findOne({ workspace: params.workspace, contact: params.contact });
    if (!existing) {
      return { ok: false, statusCode: 404, error: 'conversation not found' };
    }
    return { ok: false, statusCode: 409, error: 'conversation held by another agent' };
  }

  if (before.assignee !== null) {
    await emitWorkspaceEvent(params.workspace, 'conversation.assigned', {
      contact: params.contact,
      assignee: null,
    });
  }

  return { ok: true, statusCode: 200 };
}

export async function updateConversationStatus(params: {
  workspace: string;
  contact: string;
  status: 'open' | 'closed';
}): Promise<{ ok: true } | { ok: false; statusCode: 404; error: string }> {
  const { conversations } = await getCollections();
  const now = new Date();
  const before = await conversations.findOneAndUpdate(
    { workspace: params.workspace, contact: params.contact },
    { $set: { status: params.status, updated_at: now } },
    { returnDocument: 'before' },
  );

  if (!before) {
    return { ok: false, statusCode: 404, error: 'conversation not found' };
  }

  if (before.status !== params.status) {
    await emitWorkspaceEvent(params.workspace, 'conversation.status', {
      contact: params.contact,
      status: params.status,
    });
  }

  return { ok: true };
}


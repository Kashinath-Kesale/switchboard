import { MongoClient, type Collection, type Db } from 'mongodb';
import { config } from './config.js';

export type ConversationStatus = 'open' | 'closed';
export type MessageDirection = 'inbound' | 'outbound';
export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';

export interface ConversationDoc {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: ConversationStatus;
  last_activity_at: Date;
  last_message_preview: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface MessageDoc {
  workspace: string;
  contact: string;
  direction: MessageDirection;
  text: string;
  occurred_at: Date;
  created_at: Date;
  updated_at: Date;
  // Inbound fields
  pigeon_message_id?: string;
  event_id?: string;
  // Outbound fields
  client_ref?: string;
  status?: OutboundStatus;
  pigeon_id?: string | null;
  attempt_count?: number;
  next_attempt_at?: Date;
  lease_owner?: string | null;
  lease_expires_at?: Date | null;
  last_error?: string | null;
}

export interface WsCounterDoc {
  _id: string; // workspace id
  seq: number;
}

export interface WsEventDoc {
  workspace: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: Date;
}

let client: MongoClient | undefined;
let indexesPromise: Promise<void> | undefined;

// Connects on first use. Call from anywhere: const db = await getDb();
export async function getDb(): Promise<Db> {
  if (!client) {
    client = new MongoClient(config.mongoUrl);
    await client.connect();
  }
  return client.db();
}

export interface Collections {
  conversations: Collection<ConversationDoc>;
  messages: Collection<MessageDoc>;
  wsCounters: Collection<WsCounterDoc>;
  wsEvents: Collection<WsEventDoc>;
}

export async function getCollections(): Promise<Collections> {
  const db = await getDb();
  return {
    conversations: db.collection<ConversationDoc>('conversations'),
    messages: db.collection<MessageDoc>('messages'),
    wsCounters: db.collection<WsCounterDoc>('ws_counters'),
    wsEvents: db.collection<WsEventDoc>('ws_events'),
  };
}

/** Ensure all required unique and query indexes exist once per process. */
export async function ensureIndexes(): Promise<void> {
  if (!indexesPromise) {
    indexesPromise = (async () => {
      const { conversations, messages, wsEvents } = await getCollections();
      await Promise.all([
        conversations.createIndex({ workspace: 1, contact: 1 }, { unique: true }),
        conversations.createIndex({ workspace: 1, last_activity_at: -1 }),
        messages.createIndex(
          { workspace: 1, pigeon_message_id: 1 },
          {
            unique: true,
            partialFilterExpression: {
              direction: 'inbound',
              pigeon_message_id: { $type: 'string' },
            },
          },
        ),
        messages.createIndex(
          { workspace: 1, client_ref: 1 },
          {
            unique: true,
            partialFilterExpression: {
              direction: 'outbound',
              client_ref: { $type: 'string' },
            },
          },
        ),
        messages.createIndex({ workspace: 1, contact: 1, occurred_at: 1, pigeon_message_id: 1 }),
        messages.createIndex({ direction: 1, status: 1, next_attempt_at: 1, lease_expires_at: 1 }),
        wsEvents.createIndex({ workspace: 1, seq: 1 }, { unique: true }),
      ]);
    })();
  }
  return indexesPromise;
}

export async function closeDb(): Promise<void> {
  if (client) {
    await client.close();
    client = undefined;
    indexesPromise = undefined;
  }
}

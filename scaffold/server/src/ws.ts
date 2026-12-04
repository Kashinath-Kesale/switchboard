import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Redis } from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';
import { getCollections } from './db.js';
import { getRedis } from './redis.js';
import { getSessionFromCookieHeader } from './services/oidc.js';

interface WsFrame {
  seq: number;
  type: string;
  [key: string]: unknown;
}

interface ClientState {
  ws: WebSocket;
  workspace: string;
  replaying: boolean;
  lastSentSeq: number;
  buffer: WsFrame[];
  gapTimer?: NodeJS.Timeout;
  flushingGap: boolean;
}

const clientsByWorkspace = new Map<string, Set<ClientState>>();
let subscriber: Redis | undefined;

function addClient(client: ClientState): void {
  let set = clientsByWorkspace.get(client.workspace);
  if (!set) {
    set = new Set();
    clientsByWorkspace.set(client.workspace, set);
  }
  set.add(client);
}

function removeClient(client: ClientState): void {
  if (client.gapTimer) {
    clearTimeout(client.gapTimer);
    client.gapTimer = undefined;
  }
  const set = clientsByWorkspace.get(client.workspace);
  if (!set) return;
  set.delete(client);
  if (set.size === 0) {
    clientsByWorkspace.delete(client.workspace);
  }
}

function sendFrame(client: ClientState, frame: WsFrame): void {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  if (frame.seq <= client.lastSentSeq) return;
  client.ws.send(JSON.stringify(frame));
  client.lastSentSeq = frame.seq;
}

function drainContiguousBuffer(client: ClientState): void {
  if (client.buffer.length === 0) return;
  client.buffer.sort((a, b) => a.seq - b.seq);
  while (client.buffer.length > 0) {
    const next = client.buffer[0];
    if (next.seq <= client.lastSentSeq) {
      client.buffer.shift();
      continue;
    }
    if (next.seq === client.lastSentSeq + 1) {
      client.buffer.shift();
      sendFrame(client, next);
      continue;
    }
    break;
  }
}

async function backfillGapFromDb(client: ClientState): Promise<void> {
  if (client.flushingGap || client.ws.readyState !== WebSocket.OPEN) return;
  client.flushingGap = true;
  try {
    const { wsEvents } = await getCollections();
    const missed = await wsEvents
      .find({ workspace: client.workspace, seq: { $gt: client.lastSentSeq } })
      .sort({ seq: 1 })
      .toArray();
    for (const doc of missed) {
      sendFrame(client, doc.payload as WsFrame);
    }
    drainContiguousBuffer(client);
  } catch (err) {
    console.error('ws gap backfill error', err);
  } finally {
    client.flushingGap = false;
  }
}

function deliverLiveFrame(client: ClientState, frame: WsFrame): void {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  if (client.replaying) {
    client.buffer.push(frame);
    return;
  }
  if (frame.seq <= client.lastSentSeq) return;

  if (frame.seq === client.lastSentSeq + 1) {
    sendFrame(client, frame);
    drainContiguousBuffer(client);
    if (client.buffer.length === 0 && client.gapTimer) {
      clearTimeout(client.gapTimer);
      client.gapTimer = undefined;
    }
    return;
  }

  // Out-of-order arrival from concurrent instances: hold briefly, then backfill from MongoDB if needed.
  client.buffer.push(frame);
  if (!client.gapTimer) {
    client.gapTimer = setTimeout(() => {
      client.gapTimer = undefined;
      void backfillGapFromDb(client);
    }, 35);
    client.gapTimer.unref();
  }
}

async function handleConnection(ws: WebSocket, workspace: string, afterParam: string | null): Promise<void> {
  let afterSeq: number | null = null;
  if (afterParam !== null && afterParam !== '') {
    const parsed = Number(afterParam);
    if (!Number.isInteger(parsed) || parsed < 0) {
      ws.close(1008, 'invalid after parameter');
      return;
    }
    afterSeq = parsed;
  }

  const client: ClientState = {
    ws,
    workspace,
    replaying: true,
    lastSentSeq: afterSeq ?? 0,
    buffer: [],
    flushingGap: false,
  };

  addClient(client);
  ws.on('close', () => removeClient(client));
  ws.on('error', () => removeClient(client));

  try {
    const { wsCounters, wsEvents } = await getCollections();
    if (afterSeq !== null) {
      const missed = await wsEvents
        .find({ workspace, seq: { $gt: afterSeq } })
        .sort({ seq: 1 })
        .toArray();
      for (const doc of missed) {
        sendFrame(client, doc.payload as WsFrame);
      }
    } else {
      const counter = await wsCounters.findOne({ _id: workspace });
      client.lastSentSeq = counter?.seq ?? 0;
    }

    client.replaying = false;
    drainContiguousBuffer(client);
    if (client.buffer.length > 0) {
      void backfillGapFromDb(client);
    }
  } catch (err) {
    console.error('ws replay error', err);
    removeClient(client);
    ws.close(1011, 'replay error');
  }
}

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export async function setupWebSocketServer(httpServer: HttpServer): Promise<void> {
  const wss = new WebSocketServer({ noServer: true });

  subscriber = getRedis().duplicate({ lazyConnect: false, maxRetriesPerRequest: 2 });
  subscriber.on('pmessage', (_pattern, channel, message) => {
    if (!channel.startsWith('ws:')) return;
    const workspace = channel.slice(3);
    const clients = clientsByWorkspace.get(workspace);
    if (!clients || clients.size === 0) return;

    let frame: WsFrame;
    try {
      frame = JSON.parse(message) as WsFrame;
    } catch {
      return;
    }
    if (typeof frame?.seq !== 'number') return;

    for (const client of clients) {
      deliverLiveFrame(client, frame);
    }
  });
  await subscriber.psubscribe('ws:*');

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/ws') {
          rejectUpgrade(socket, '404 Not Found');
          return;
        }

        const workspace = (url.searchParams.get('workspace') ?? '').trim();
        const user = await getSessionFromCookieHeader(req.headers.cookie);
        if (!user) {
          rejectUpgrade(socket, '401 Unauthorized');
          return;
        }

        if (!workspace || !user.workspaces.some((w) => w.id === workspace)) {
          rejectUpgrade(socket, '403 Forbidden');
          return;
        }

        wss.handleUpgrade(req, socket, head, (ws) => {
          void handleConnection(ws, workspace, url.searchParams.get('after'));
        });
      } catch (err) {
        console.error('ws upgrade error', err);
        rejectUpgrade(socket, '500 Internal Server Error');
      }
    })();
  });
}

export function closeWebSocketSubscriber(): void {
  if (subscriber) {
    subscriber.disconnect();
    subscriber = undefined;
  }
  for (const clients of clientsByWorkspace.values()) {
    for (const c of clients) {
      try {
        c.ws.close();
      } catch {
        // ignore
      }
    }
  }
  clientsByWorkspace.clear();
}

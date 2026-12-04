import express from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { closeDb, ensureIndexes, getDb } from './db.js';
import { getRedis } from './redis.js';
import { createApiRouter } from './routes/api.js';
import { createAuthRouter } from './routes/auth.js';
import { createGraderRouter } from './routes/grader.js';
import { createWebhookRouter } from './routes/webhooks.js';
import { startOutboxWorker, stopOutboxWorker } from './services/outbox.js';
import { closeWebSocketSubscriber, setupWebSocketServer } from './ws.js';

const app = express();
let ready = false;

app.get('/healthz', (_req, res) => {
  if (!ready) {
    res.status(503).json({ ok: false });
    return;
  }
  res.json({ ok: true });
});

// Mount /webhooks BEFORE any global JSON body parser so raw body bytes remain intact for HMAC verification.
app.use('/webhooks', createWebhookRouter());
app.use('/__grader', createGraderRouter());
app.use('/auth', createAuthRouter());
app.use('/api', createApiRouter());

// Global body-parser error handler -> 4xx instead of 500
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err && typeof err === 'object') {
    const e = err as { type?: string; status?: number };
    if (e.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid json' });
      return;
    }
    if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
      res.status(e.status).json({ error: e.type ?? 'bad request' });
      return;
    }
  }
  next(err);
});

const server = createServer(app);

async function bootstrap(): Promise<void> {
  await getDb();
  await ensureIndexes();
  await getRedis().ping();
  await setupWebSocketServer(server);
  startOutboxWorker();
  ready = true;

  server.listen(config.port, () => {
    console.log(`server on http://localhost:${config.port}`);
  });
}

async function shutdown(): Promise<void> {
  ready = false;
  stopOutboxWorker();
  closeWebSocketSubscriber();
  server.close();
  await closeDb().catch(() => {});
  getRedis().disconnect();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

bootstrap().catch((err) => {
  console.error('failed to start server', err);
  process.exit(1);
});

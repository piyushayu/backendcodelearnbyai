import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import { cacheAside } from './strategies/cache-aside';
import { readThrough } from './strategies/read-through';
import { log } from './lib/log';
import { db } from './lib/db';
import { listKeys, pingRedis, redis } from './lib/redis';
import { dashboardHtml } from './lib/ui';

const app = express();
const PORT = Number(process.env.CACHE_PORT ?? 3100);
/** Changes on every server start — the dashboard auto-reloads when it changes. */
const BUILD = Date.now();

app.use(express.json());

app.get('/', (_req: Request, res: Response) => {
  // Never let the browser keep an old dashboard after a code change.
  res.set('Cache-Control', 'no-store');
  res.type('html').send(dashboardHtml());
});

// Strategy modules. More get mounted here as each module is built.
app.use('/api/cache-aside', cacheAside);
app.use('/api/read-through', readThrough);

// The dashboard polls this every ~800ms.
app.get('/api/state', async (req: Request, res: Response) => {
  const after = Number(req.query.after ?? 0) || 0;

  let ping: number | null = null;
  let keys: Awaited<ReturnType<typeof listKeys>> = [];

  try {
    ping = await pingRedis();
    const [asideKeys, readThroughKeys] = await Promise.all([
      listKeys('aside:*'),
      listKeys('rt:*'),
    ]);
    keys = [...asideKeys, ...readThroughKeys];
  } catch {
    ping = null;
  }

  res.json({
    build: BUILD,
    now: Date.now(),
    redis: { status: redis.status, ping },
    stats: {
      aside: log.stats('aside'),
      'read-through': log.stats('read-through'),
    },
    logs: log.since(after),
    keys,
  });
});

// Convenience reset for the whole lab (the dashboard resets one module at a time).
app.post('/api/reset', async (_req: Request, res: Response) => {
  try {
    if (redis.status === 'ready') {
      const keys = [...(await redis.keys('aside:*')), ...(await redis.keys('rt:*'))];
      if (keys.length > 0) await Promise.all(keys.map((key) => redis.del(key)));
    }
  } catch {
    // Redis down: nothing to flush.
  }

  db.reset();
  log.reset();
  res.json({ ok: true });
});

// Central error handler so a crash in one strategy never kills the lab.
app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[error]', error);
  log.error('system', error.message);
  res.status(500).json({ error: error.message });
});

app.listen(PORT, () => {
  console.log('');
  console.log('  Redis Caching Lab');
  console.log(`  Dashboard -> http://localhost:${PORT}`);
  console.log(`  Redis     -> ${process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'}`);
  console.log('');
});

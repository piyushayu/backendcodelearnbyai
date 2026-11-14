/**
 * MODULE 2 — READ-THROUGH
 *
 * Same reads as cache-aside, different OWNERSHIP.
 *
 * In cache-aside the route looked like:
 *
 *     const cached = await redis.get(key);      // app checks
 *     if (cached) return cached;                // app branches
 *     const user = await db.findUser(id);       // app loads
 *     await redis.set(key, user, ttl);          // app fills
 *
 * Here the route knows NOTHING about that. It asks a CacheProvider:
 *
 *     const user = await provider.getOrLoad(key, () => db.findUser(id));
 *
 * The provider checks, loads and fills. The handler has no miss branch, no
 * TTL, no Redis call. That is the whole difference — and the reason
 * read-through is usually shipped as a library / ORM cache, not by hand.
 *
 * Writes are NOT solved by read-through. The write path still has to
 * invalidate (or pair with write-through / write-behind).
 */

import { Router } from 'express';
import { cacheDel, cacheGet, cacheSet, redis } from '../lib/redis';
import { db, User } from '../lib/db';
import { log } from '../lib/log';

export const NS = 'read-through';
const KEY_PREFIX = 'rt';
const TTL_SECONDS = 60;

const keyFor = (id: string) => `${KEY_PREFIX}:user:${id}`;
const now = () => performance.now();
const elapsed = (startedAt: number) => Math.round((performance.now() - startedAt) * 10) / 10;

// --------------------------------------------------------------------------
// The cache provider — every cache decision lives here, not in the handlers.
// --------------------------------------------------------------------------
class CacheProvider {
  constructor(
    private readonly ns: string,
    private readonly ttlSeconds: number,
  ) {}

  /**
   * Returns the value for `key`, calling `loader` only on a miss.
   * `hit: true` means the value came from Redis.
   */
  async getOrLoad<T>(
    key: string,
    loader: () => Promise<T | null>,
  ): Promise<{ value: T | null; hit: boolean }> {
    const started = now();

    try {
      const cached = await cacheGet<T>(key);
      if (cached !== null) {
        log.hit(this.ns, key, elapsed(started));
        return { value: cached, hit: true };
      }
    } catch {
      // A cache problem must never fail the request.
      log.error(this.ns, 'Redis unavailable on read — provider falls back to the loader');
    }

    log.miss(this.ns, key, elapsed(started));

    // Miss: the provider calls the loader itself.
    const value = await loader();

    if (value !== null) {
      const fillStarted = now();
      try {
        await cacheSet(key, value, this.ttlSeconds);
        log.set(this.ns, key, this.ttlSeconds, elapsed(fillStarted));
      } catch {
        log.error(this.ns, 'Redis unavailable on fill — value still returned');
      }
    }

    return { value, hit: false };
  }

  async invalidate(key: string): Promise<void> {
    const started = now();
    await cacheDel(key);
    log.del(this.ns, key, elapsed(started));
  }
}

const provider = new CacheProvider(NS, TTL_SECONDS);

export const readThrough = Router();

// --------------------------------------------------------------------------
// LIST (fast, un-cached — dashboard dropdown)
// --------------------------------------------------------------------------
readThrough.get('/users', (_req, res) => {
  res.json({ users: db.listUsers() });
});

// --------------------------------------------------------------------------
// READ — notice what is NOT here: no redis.get, no miss branch, no SET.
// --------------------------------------------------------------------------
readThrough.get('/users/:id', async (req, res) => {
  const started = now();
  const id = req.params.id;

  const { value: user, hit } = await provider.getOrLoad(keyFor(id), () => db.findUser(NS, id));

  if (!user) {
    const ms = elapsed(started);
    log.request(NS, ms);
    return res.status(404).json({ error: `User ${id} not found`, ms });
  }

  const ms = elapsed(started);
  log.request(NS, ms);
  return res.json({ source: hit ? 'cache' : 'db', user, ms });
});

// --------------------------------------------------------------------------
// WRITE — read-through does not define writes; we still invalidate by hand.
// --------------------------------------------------------------------------
readThrough.put('/users/:id', async (req, res) => {
  const started = now();
  const id = req.params.id;

  const current = await db.findUser(NS, id);
  if (!current) {
    const ms = elapsed(started);
    log.request(NS, ms);
    return res.status(404).json({ error: `User ${id} not found`, ms });
  }

  const updated: User = {
    ...current,
    ...(req.body as Partial<User>),
    id,
    updatedAt: new Date().toISOString(),
  };

  await db.saveUser(NS, updated);
  await provider.invalidate(keyFor(id));

  const ms = elapsed(started);
  log.request(NS, ms);
  return res.json({ user: updated, invalidated: keyFor(id), ms });
});

// --------------------------------------------------------------------------
// DEMO: another service writes straight to the DB, bypassing this API.
// Read-through has exactly the same stale window as cache-aside.
// --------------------------------------------------------------------------
readThrough.post('/dev/direct-db-write/:id', async (req, res) => {
  const started = now();
  const id = req.params.id;

  const current = await db.findUser(NS, id);
  if (!current) {
    const ms = elapsed(started);
    log.request(NS, ms);
    return res.status(404).json({ error: `User ${id} not found`, ms });
  }

  const updated: User = {
    ...current,
    ...(req.body as Partial<User>),
    id,
    updatedAt: new Date().toISOString(),
  };

  await db.saveUser(NS, updated);
  log.info(NS, 'DB written directly — cache NOT invalidated (stale window starts now)');

  const ms = elapsed(started);
  log.request(NS, ms);
  return res.json({
    user: updated,
    cacheStaleUntilTtl: keyFor(id),
    note: 'Read-through still needs invalidation on writes. The TTL is the only safety net here.',
    ms,
  });
});

readThrough.delete('/cache/:id', async (req, res) => {
  const key = keyFor(req.params.id);
  try {
    await provider.invalidate(key);
    return res.json({ evicted: key, note: 'Next GET will be a MISS and read fresh data.' });
  } catch {
    return res.status(503).json({ error: 'Redis unavailable' });
  }
});

readThrough.post('/reset', async (_req, res) => {
  try {
    if (redis.status === 'ready') {
      const keys = await redis.keys(`${KEY_PREFIX}:*`);
      if (keys.length > 0) await Promise.all(keys.map((key) => cacheDel(key)));
    }
  } catch {
    // Redis down: nothing to clear.
  }

  db.reset();
  log.resetNamespace(NS);
  log.info(NS, 'Lab reset — DB reseeded, read-through cache flushed');
  res.json({ ok: true });
});

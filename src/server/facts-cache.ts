import type { Facts } from '../core/facts.ts';

const HOUR = 3_600_000;
const COLLAB_TTL = 24 * HOUR;
const NOT_FOUND_TTL = HOUR;

type Entry = { value: unknown; expires: number };

/**
 * In-memory cache plus one shared in-flight limit around a Facts client.
 * Version facts never expire, collaborators last 24 h, 'not-found' 1 h, 'failed' is never kept.
 */
export function cachedFacts(inner: Facts, opts: { now?: () => number; maxEntries?: number; concurrency?: number } = {}): Facts {
  const now = opts.now ?? Date.now;
  const maxEntries = opts.maxEntries ?? 50_000;
  const limit = Math.max(1, Math.floor(opts.concurrency ?? 15));

  const cache = new Map<string, Entry>(); // insertion order = age, oldest first
  let active = 0;
  const waiting: (() => void)[] = [];

  async function slot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      // Hand the slot straight to the next waiter, otherwise free it.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function cached<T extends string | object>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit) {
      if (hit.expires > now()) return hit.value as T;
      cache.delete(key);
    }
    const value = await slot(load);
    if (value !== 'failed') {
      const life = value === 'not-found' ? NOT_FOUND_TTL : ttl;
      cache.delete(key);
      cache.set(key, { value, expires: now() + life });
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value as string);
    }
    return value;
  }

  return {
    version: (name, version) => cached(`v\0${name}\0${version}`, Infinity, () => inner.version(name, version)),
    collaborators: (name) => cached(`c\0${name}`, COLLAB_TTL, () => inner.collaborators(name)),
  };
}

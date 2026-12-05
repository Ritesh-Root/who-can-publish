import type { Facts } from '../core/facts.ts';
import type { VersionFacts } from '../core/types.ts';

const HOUR = 3_600_000;
const COLLAB_TTL = 24 * HOUR;
const NOT_FOUND_TTL = HOUR;

type Entry = { value: unknown; expires: number };

/** Evicts oldest-first: Map keeps insertion order. */
function put(map: Map<string, Entry>, key: string, entry: Entry, max: number): void {
  map.delete(key);
  map.set(key, entry);
  while (map.size > max) map.delete(map.keys().next().value as string);
}

/**
 * In-memory cache plus one shared in-flight limit around a Facts client.
 * Version facts never expire, collaborators last 24 h, 'failed' is never kept.
 * 'not-found' lasts 1 h in a separate, smaller cache so junk names cannot push real facts out.
 * Identical lookups running at the same time share one call.
 */
export function cachedFacts(
  inner: Facts,
  opts: { now?: () => number; maxEntries?: number; maxNotFound?: number; concurrency?: number } = {},
): Facts & { peek(name: string, version: string): VersionFacts | 'not-found' | undefined } {
  const now = opts.now ?? Date.now;
  const maxEntries = opts.maxEntries ?? 50_000;
  const maxNotFound = opts.maxNotFound ?? 10_000;
  const limit = Math.max(1, Math.floor(opts.concurrency ?? 15));

  const cache = new Map<string, Entry>();
  const missing = new Map<string, Entry>();
  const inflight = new Map<string, Promise<unknown>>();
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

  function fresh(map: Map<string, Entry>, key: string): Entry | undefined {
    const hit = map.get(key);
    if (hit && hit.expires <= now()) {
      map.delete(key);
      return undefined;
    }
    return hit;
  }

  async function cached<T extends string | object>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = fresh(cache, key) ?? fresh(missing, key);
    if (hit) return hit.value as T;
    const running = inflight.get(key);
    if (running) return running as Promise<T>;
    const p = slot(load)
      .then((value) => {
        if (value === 'not-found') put(missing, key, { value, expires: now() + NOT_FOUND_TTL }, maxNotFound);
        else if (value !== 'failed') put(cache, key, { value, expires: now() + ttl }, maxEntries);
        return value;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  const versionKey = (name: string, version: string) => `v\0${name}\0${version}`;

  return {
    version: (name, version) => cached(versionKey(name, version), Infinity, () => inner.version(name, version)),
    collaborators: (name) => cached(`c\0${name}`, COLLAB_TTL, () => inner.collaborators(name)),
    // The fresh cached version result (a fact or a remembered 404), or undefined. Never calls inner, never waits.
    peek: (name, version) => {
      const key = versionKey(name, version);
      return (fresh(cache, key) ?? fresh(missing, key))?.value as VersionFacts | 'not-found' | undefined;
    },
  };
}

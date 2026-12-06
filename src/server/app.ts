import { readdirSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { Facts } from '../core/facts.ts';
import { signalsFromFacts } from '../core/history.ts';
import { mapPool } from '../core/pool.ts';
import { buildReport } from '../core/report.ts';
import type { PackageRow } from '../core/report.ts';
import type { HistoryFact, HistorySignal, HistoryState, LockedPackage, VersionFacts } from '../core/types.ts';
import { isValidName, isValidVersion } from '../core/validate.ts';
import type { createBackfill } from './backfill.ts';
import type { Store, TrendPoint } from './store.ts';

export type Deps = {
  store: Store;
  backfill: ReturnType<typeof createBackfill>;
  // `peek` is the cached facts client's cache probe; without it every package counts as uncached.
  facts: Facts & { peek?: (name: string, version: string) => VersionFacts | 'not-found' | undefined };
  allowedHosts: string[];
  staticRoot: string;
  now?: () => number;
  deadlineMs?: number; // per report request, default 45 s
  storeTimeoutMs?: number; // per store call, default 5 s
  trustProxy?: boolean; // honour x-forwarded-for from a loopback peer, default true; false for local dev, where every peer is loopback
};

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_PACKAGES = 5000;
const LOOKUP_CONCURRENCY = 16; // the shared cap lives in the cached facts client
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_IPS = 100_000;
const TREND_CACHE_MS = 60_000;
const TREND_FAILURE_MS = 10_000;
const BUDGET = 5000; // uncached registry lookups per client per BUDGET_WINDOW_MS
const BUDGET_WINDOW_MS = 600_000;
const GLOBAL_BUDGET = 20_000; // uncached registry lookups, all clients together, per BUDGET_WINDOW_MS
const BUDGET_BUCKET_MS = 10_000;
const MAX_REPORTS_IN_FLIGHT = 8;
const MAX_REPORTS_PER_CLIENT = 2; // per IPv6 /56 (per address for IPv4)
const MAX_REPORTS_PER_48 = 4; // per IPv6 /48
const MAX_VERSIONS_PER_NAME = 50;
const HISTORY_BATCH_NAMES = 250;
const MAX_ENQUEUE_PER_REQUEST = 500;
const DAILY_ENQUEUE_QUOTA = 5000; // newly enqueued names per rolling day, all clients together: the storage ceiling
const CLIENT_ENQUEUE_QUOTA = 1500; // the same, per client (IPv4 address or IPv6 /48), so one client cannot spend the shared quota
const DAY_MS = 86_400_000;
const DEFAULT_DEADLINE_MS = 45_000;
const DEFAULT_STORE_TIMEOUT_MS = 5000;

const HEADERS = {
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const TYPES = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  woff2: 'font/woff2',
  webp: 'image/webp',
  svg: 'image/svg+xml',
} as const;

type Lookup = VersionFacts | 'not-found' | 'failed';

/** nginx on the same machine appends the real client as the last x-forwarded-for hop; any other peer is taken at its word. */
export function clientIp(socketAddress: string | undefined, forwardedFor: string | undefined, trustProxy = true): string {
  const socket = socketAddress ?? 'unknown';
  if (!trustProxy || (socket !== '127.0.0.1' && socket !== '::ffff:127.0.0.1')) return socket;
  const last = forwardedFor?.split(',').pop()?.trim();
  return last !== undefined && isIP(last) !== 0 ? last : socket;
}

/**
 * Client key: IPv6 clients share one key per /64 (one subscriber holds the whole prefix), per /56 when
 * `prefixBits` is 56 (a subscriber may hold 256 /64s), or per /48 when it is 48. IPv4-mapped addresses key as plain IPv4.
 */
export function ipKey(ip: string, prefixBits: 64 | 56 | 48 = 64): string {
  if (isIP(ip) !== 6) return ip;
  let text = ip.split('%')[0]!.toLowerCase();
  const tail = text.slice(text.lastIndexOf(':') + 1);
  if (tail.includes('.')) {
    const [a, b, c, d] = tail.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, text.lastIndexOf(':') + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', rest] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = rest === undefined || rest === '' ? [] : rest.split(':');
  const groups = rest === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  const n = groups.map((g) => parseInt(g, 16));
  if (n.slice(0, 5).every((g) => g === 0) && n[5] === 0xffff) return `${n[6]! >> 8}.${n[6]! & 255}.${n[7]! >> 8}.${n[7]! & 255}`;
  const groups4 = prefixBits === 48 ? n.slice(0, 3) : [...n.slice(0, 3), prefixBits === 64 ? n[3]! : n[3]! & 0xff00];
  return `v6:${groups4.map((g) => g.toString(16)).join(':')}`;
}

/** Rejects if the promise has not settled in `ms`; the late result is dropped. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// Exact URL path -> file, built once. Names come from readdir at startup, never from a request.
function staticMap(root: string): Map<string, { file: string; type: string }> {
  const map = new Map<string, { file: string; type: string }>();
  map.set('/', { file: join(root, 'web/index.html'), type: TYPES.html });
  map.set('/index.html', { file: join(root, 'web/index.html'), type: TYPES.html });
  map.set('/style.css', { file: join(root, 'web/style.css'), type: TYPES.css });
  const addDir = (dir: string, urlPrefix: string, types: Record<string, string>) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return; // a missing directory means no entries
    }
    for (const e of entries) {
      const dot = e.name.lastIndexOf('.');
      const type = types[e.name.slice(dot + 1)];
      if (e.isFile() && dot > 0 && type !== undefined && /^[A-Za-z0-9._-]+$/.test(e.name)) {
        map.set(urlPrefix + e.name, { file: join(root, dir, e.name), type });
      }
    }
  };
  addDir('dist/web', '/web/', { js: TYPES.js });
  addDir('dist/src/core', '/src/core/', { js: TYPES.js });
  addDir('web/fonts', '/fonts/', { woff2: TYPES.woff2 });
  addDir('web/img', '/img/', { webp: TYPES.webp, svg: TYPES.svg });
  return map;
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { ...HEADERS, 'content-type': type, 'content-length': Buffer.byteLength(body), ...extra });
  res.end(body);
}

const sendJson = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) =>
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8', { 'cache-control': 'no-store', ...extra });

// Error bodies are fixed strings: nothing from the request is ever echoed.
const fail = (res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}) =>
  sendJson(res, status, { error: message }, extra);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Collects the body; resolves 'too-large' the moment the limit is crossed, null if the client went away. */
function readBody(req: IncomingMessage): Promise<Buffer | 'too-large' | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (v: Buffer | 'too-large' | null) => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onGone);
      req.off('close', onGone);
      resolve(v);
    };
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.pause();
        done('too-large');
      } else chunks.push(c);
    };
    const onEnd = () => done(Buffer.concat(chunks));
    const onGone = () => done(null);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onGone);
    req.on('close', onGone);
  });
}

/** Validates the request body; returns deduped packages (hasInstallScript OR-ed) or null for any defect. */
function parsePackages(text: string): LockedPackage[] | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(body) || Object.keys(body).length !== 1 || !Array.isArray(body.packages)) return null;
  if (body.packages.length > MAX_PACKAGES) return null;
  const byKey = new Map<string, LockedPackage>();
  const versionsPerName = new Map<string, number>();
  for (const item of body.packages as unknown[]) {
    if (!isObject(item)) return null;
    const { name, version, hasInstallScript } = item;
    if (typeof name !== 'string' || typeof version !== 'string' || typeof hasInstallScript !== 'boolean') return null;
    if (!isValidName(name) || !isValidVersion(version)) return null;
    const key = `${name}@${version}`;
    const seen = byKey.get(key);
    if (seen) seen.hasInstallScript ||= hasInstallScript;
    else {
      byKey.set(key, { name, version, hasInstallScript });
      // One name with hundreds of versions is not an app's lockfile; it only costs history work.
      const count = (versionsPerName.get(name) ?? 0) + 1;
      if (count > MAX_VERSIONS_PER_NAME) return null;
      versionsPerName.set(name, count);
    }
  }
  return [...byKey.values()];
}

export function createHandler(deps: Deps): (req: IncomingMessage, res: ServerResponse) => void {
  const { store, backfill, facts, allowedHosts, staticRoot } = deps;
  const trustProxy = deps.trustProxy ?? true;
  const now = deps.now ?? Date.now;
  const files = staticMap(staticRoot);

  const storeTimeoutMs = deps.storeTimeoutMs ?? DEFAULT_STORE_TIMEOUT_MS;
  const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;

  const hits = new Map<string, { start: number; count: number }>();
  const spent = new Map<string, { t: number; n: number }[]>(); // uncached lookups charged per client
  let globalSpent: { t: number; n: number }[] = []; // same, all clients, in 10 s buckets so it stays tiny
  const chargedNames = new Map<string, { at: number; client: string }>(); // name -> first enqueue; the rolling daily quotas
  const chargedPerClient = new Map<string, number>(); // client (/48 key) -> names it has charged in the window
  let lastPrune = now();
  // Both maps are swept once a minute and capped, oldest first, so they stay bounded.
  function prune(t: number): void {
    if (t - lastPrune < RATE_WINDOW_MS) return;
    lastPrune = t;
    for (const [k, v] of hits) if (t - v.start >= RATE_WINDOW_MS) hits.delete(k);
    for (const [k, v] of spent) {
      const keep = v.filter((e) => t - e.t < BUDGET_WINDOW_MS);
      if (keep.length > 0) spent.set(k, keep);
      else spent.delete(k);
    }
    globalSpent = globalSpent.filter((e) => t - e.t < BUDGET_WINDOW_MS);
  }
  // True when this request is over the limit. Counts every request, so a flood of bad ones is limited too.
  function limited(key: string): boolean {
    const t = now();
    prune(t);
    let entry = hits.get(key);
    if (!entry || t - entry.start >= RATE_WINDOW_MS) {
      entry = { start: t, count: 0 };
      hits.delete(key);
      hits.set(key, entry);
      while (hits.size > RATE_MAX_IPS) hits.delete(hits.keys().next().value as string);
    }
    return ++entry.count > RATE_LIMIT;
  }
  // Spends `n` uncached lookups from the client's rolling budget and the server-wide one; nothing is spent
  // unless both fit. 'client' and 'global' say which limit refused it.
  function charge(key: string, n: number): 'ok' | 'client' | 'global' {
    const t = now();
    prune(t);
    const live = (spent.get(key) ?? []).filter((e) => t - e.t < BUDGET_WINDOW_MS);
    if (live.reduce((sum, e) => sum + e.n, 0) + n > BUDGET) return 'client';
    const live2 = globalSpent.filter((e) => t - e.t < BUDGET_WINDOW_MS);
    if (live2.reduce((sum, e) => sum + e.n, 0) + n > GLOBAL_BUDGET) return 'global';
    if (n > 0) {
      live.push({ t, n });
      spent.delete(key);
      spent.set(key, live);
      while (spent.size > RATE_MAX_IPS) spent.delete(spent.keys().next().value as string);
      const bucket = t - (t % BUDGET_BUCKET_MS);
      const last = live2.at(-1);
      if (last?.t === bucket) last.n += n;
      else live2.push({ t: bucket, n });
      globalSpent = live2;
    }
    return 'ok';
  }

  let inFlight = 0; // report requests currently doing lookups
  const perClient = new Map<string, number>(); // same, per IPv6 /56 (or IPv4 address); entries are deleted at zero
  const per48 = new Map<string, number>(); // same, per IPv6 /48 (IPv4 keys equal the address and never reach the cap)
  let trendCache: { at: number; points: TrendPoint[] } | undefined;
  let trendFailedAt = -Infinity;
  let trendRunning: Promise<TrendPoint[]> | undefined;
  // One query at a time for all callers; a failure is remembered briefly so a dead database is not hammered.
  async function trend(): Promise<TrendPoint[]> {
    if (trendCache && now() - trendCache.at < TREND_CACHE_MS) return trendCache.points;
    if (now() - trendFailedAt < TREND_FAILURE_MS) throw new Error('trend recently failed');
    trendRunning ??= withTimeout(store.trend(), storeTimeoutMs)
      .then(
        (points) => {
          trendCache = { at: now(), points };
          return points;
        },
        (err: unknown) => {
          trendFailedAt = now();
          throw err;
        },
      )
      .finally(() => {
        trendRunning = undefined;
      });
    return trendRunning;
  }

  // A package is ready when the store has history for its name that includes the locked version.
  // Anything else is pending and its name is queued; failure to ask the store means unavailable.
  // The store is asked, in batches of names, for per-version facts the database computes, so no history rows cross the network.
  // `signal` is the request's abort signal (client gone or deadline): once it fires, no more store calls, no enqueue
  // and no quota charge, and the answer is 'unavailable'.
  async function historyFor(requested: number, packages: PackageRow[], quotaClient: string, signal: AbortSignal): Promise<HistoryState> {
    const stopped = new Promise<'stopped'>((resolve) => {
      if (signal.aborted) resolve('stopped');
      else signal.addEventListener('abort', () => resolve('stopped'), { once: true });
    });
    // Every lookup failed: nothing to judge, so never claim "ready with no signals".
    if (packages.length === 0) return requested > 0 ? { status: 'unavailable' } : { status: 'ready', signals: [] };
    const byName = new Map<string, number[]>(); // name -> indexes into `packages`, in first-seen order
    packages.forEach((p, i) => {
      const at = byName.get(p.name) ?? [];
      byName.set(p.name, at);
      at.push(i);
    });
    const names = [...byName.keys()];
    // One entry per package: 'skip' (marked unavailable), 'pending', or its signals.
    const results = new Array<'skip' | 'pending' | HistorySignal[]>(packages.length);
    for (let from = 0; from < names.length; from += HISTORY_BATCH_NAMES) {
      const batch = names.slice(from, from + HISTORY_BATCH_NAMES);
      if (signal.aborted) return { status: 'unavailable' };
      let stored: HistoryFact[];
      let unavailable: Set<string>;
      const pairs = batch.flatMap((name) => byName.get(name)!.map((i) => ({ name, version: packages[i]!.version })));
      try {
        // Racing the abort frees the request's slots at once instead of after a slow batch; the late store result is dropped.
        const got = await Promise.race([
          Promise.all([withTimeout(store.historyFacts(pairs), storeTimeoutMs), withTimeout(store.unavailable(batch), storeTimeoutMs)]),
          stopped,
        ]);
        if (got === 'stopped') return { status: 'unavailable' };
        [stored, unavailable] = got;
      } catch {
        return { status: 'unavailable' };
      }
      const foundKeys = new Set(stored.filter((f) => f.found).map((f) => `${f.name}\0${f.version}`));
      const ready: number[] = [];
      for (const name of batch) {
        for (const i of byName.get(name)!) {
          const p = packages[i]!;
          if (unavailable.has(name)) results[i] = 'skip';
          else if (!foundKeys.has(`${name}\0${p.version}`)) results[i] = 'pending';
          else ready.push(i);
        }
      }
      const found = signalsFromFacts(ready.map((i) => packages[i]!), stored);
      ready.forEach((i, k) => (results[i] = found[k]!));
    }

    if (signal.aborted) return { status: 'unavailable' };
    const pendingNames = new Set<string>();
    packages.forEach((p, i) => results[i] === 'pending' && pendingNames.add(p.name));
    const { enqueue, unavailableNames } = planBackfill([...pendingNames], quotaClient);
    if (enqueue.length > 0) backfill.enqueue(enqueue);

    const signals: HistorySignal[] = [];
    let pending = 0;
    let skipped = 0;
    results.forEach((r, i) => {
      if (r === 'skip' || (r === 'pending' && unavailableNames.has(packages[i]!.name))) skipped++;
      else if (r === 'pending') pending++;
      else signals.push(...r!);
    });
    if (pending > 0) return { status: 'pending', pendingPackages: pending };
    return skipped > 0 ? { status: 'ready', signals, unavailablePackages: skipped } : { status: 'ready', signals };
  }

  // Decides which not-ready names go to the backfill. At most 500 per request, and at most 5,000 newly enqueued
  // names per rolling day across all clients. Names over the cap stay pending (the next poll continues); new names
  // with no quota left are reported unavailable. Names enqueued earlier today cost no quota and are passed on again
  // after the new ones, so a name whose fetch failed is retried. A client over its own quota (or the global one)
  // gets "unavailable" for its new names; other clients keep their own quota.
  function planBackfill(pendingNames: string[], client: string): { enqueue: string[]; unavailableNames: Set<string> } {
    const t = now();
    for (const [name, c] of chargedNames) {
      if (t - c.at < DAY_MS) break; // insertion order is time order
      chargedNames.delete(name);
      const left = (chargedPerClient.get(c.client) ?? 1) - 1;
      if (left > 0) chargedPerClient.set(c.client, left);
      else chargedPerClient.delete(c.client);
    }
    const enqueue: string[] = [];
    const unavailableNames = new Set<string>();
    const seen: string[] = [];
    for (const name of pendingNames) {
      if (chargedNames.has(name)) seen.push(name);
      else if (chargedNames.size >= DAILY_ENQUEUE_QUOTA || (chargedPerClient.get(client) ?? 0) >= CLIENT_ENQUEUE_QUOTA) unavailableNames.add(name);
      else if (enqueue.length < MAX_ENQUEUE_PER_REQUEST) {
        chargedNames.set(name, { at: t, client });
        chargedPerClient.set(client, (chargedPerClient.get(client) ?? 0) + 1);
        enqueue.push(name);
      }
    }
    for (const name of seen) if (enqueue.length < MAX_ENQUEUE_PER_REQUEST) enqueue.push(name);
    return { enqueue, unavailableNames };
  }

  async function report(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const client = ipKey(clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'] as string | undefined, trustProxy));
    if (limited(client)) {
      return fail(res, 429, 'rate limit exceeded', { 'retry-after': '60' });
    }
    const mediaType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (mediaType !== 'application/json') return fail(res, 415, 'content-type must be application/json');

    // Answer first, then discard what the client is still sending for a short grace period before cutting it off.
    // Closing at once would reset the connection and the client could lose the 413.
    const tooLarge = () => {
      fail(res, 413, 'body too large');
      req.resume();
      const cutoff = setTimeout(() => req.destroy(), 2000);
      cutoff.unref();
      req.once('close', () => clearTimeout(cutoff));
    };
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) return tooLarge();
    const body = await readBody(req);
    if (body === null) return;
    if (body === 'too-large') return tooLarge();

    const locked = parsePackages(body.toString('utf8'));
    if (locked === null) return fail(res, 400, 'invalid request body');

    // In-flight slots and the lookup budget share one key (IPv6 /56); the rate limit stays on /64.
    // A /48 tier above it stops one subscriber from spreading requests over its /56s.
    const address = clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'] as string | undefined, trustProxy);
    const budgetKey = ipKey(address, 56);
    const key48 = ipKey(address, 48);
    const mine = perClient.get(budgetKey) ?? 0;
    const mine48 = per48.get(key48) ?? 0;
    if (mine >= MAX_REPORTS_PER_CLIENT || mine48 >= MAX_REPORTS_PER_48) return fail(res, 429, 'too many requests in progress');
    if (inFlight >= MAX_REPORTS_IN_FLIGHT) return fail(res, 503, 'server busy, try again shortly', { 'retry-after': '5' });
    inFlight++;
    perClient.set(budgetKey, mine + 1);
    per48.set(key48, mine48 + 1);
    // Aborted when the client goes away or the deadline passes; lookups not yet started are then skipped.
    const abort = new AbortController();
    const { signal } = abort;
    const onClose = () => {
      if (!res.writableFinished) abort.abort();
    };
    res.once('close', onClose);
    const deadline = setTimeout(() => abort.abort(), deadlineMs);
    try {
      // Read the cache once per package. A peeked result is used as is; only the rest is charged and looked up,
      // so an entry that expires or is evicted afterwards cannot cause an uncharged registry call.
      const versions = new Map<string, Lookup>();
      const todo: LockedPackage[] = [];
      for (const p of locked) {
        const hit = facts.peek?.(p.name, p.version);
        if (hit !== undefined) versions.set(`${p.name}@${p.version}`, hit);
        else todo.push(p);
      }
      const charged = charge(budgetKey, todo.length);
      if (charged === 'client') return fail(res, 429, 'too many new packages, try again later');
      if (charged === 'global') return fail(res, 503, 'server busy, try again later', { 'retry-after': '60' });

      const stopped = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      // Results are stored as they arrive, so an abort can stop waiting and keep what is done.
      // Anything missing from the maps is counted as failed by buildReport.
      const lookup = async <T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> => {
        const work = mapPool(items, LOOKUP_CONCURRENCY, async (item) => {
          if (!signal.aborted) await fn(item);
        });
        work.catch(() => {}); // a late failure after we stopped waiting must not go unhandled
        await Promise.race([work, stopped]);
      };

      await lookup(todo, async (p) => void versions.set(`${p.name}@${p.version}`, await facts.version(p.name, p.version)));

      // Collaborators only for names with at least one version the registry knows.
      const names = [...new Set(locked.filter((p) => typeof versions.get(`${p.name}@${p.version}`) === 'object').map((p) => p.name))];
      const collaborators = new Map<string, string[] | 'not-found' | 'failed'>();
      await lookup(names, async (n) => void collaborators.set(n, await facts.collaborators(n)));
      if (res.destroyed) return; // client gone: nothing to write

      // The page only sends packages, so lockfile-level counts are zero here; it overlays its own.
      const parsed = { packages: locked, skipped: { nonRegistry: 0, bundled: 0, invalid: 0 }, mismatched: 0, unresolved: 0 };
      const base = buildReport({ parsed, versions, collaborators, history: { status: 'unavailable' } });
      const history = await historyFor(locked.length, base.packages, key48, signal); // base.packages holds only names the registry found, so 404s are never charged
      if (res.destroyed) return;
      sendJson(res, 200, { ...base, history });
    } finally {
      abort.abort(); // stops any worker still queued, e.g. after a lookup threw
      clearTimeout(deadline);
      res.off('close', onClose);
      inFlight--;
      const left = (perClient.get(budgetKey) ?? 1) - 1;
      if (left > 0) perClient.set(budgetKey, left);
      else perClient.delete(budgetKey);
      const left48 = (per48.get(key48) ?? 1) - 1;
      if (left48 > 0) per48.set(key48, left48);
      else per48.delete(key48);
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? '').toLowerCase();
    if (!allowedHosts.some((h) => h.toLowerCase() === host)) return fail(res, 421, 'misdirected request');

    const path = (req.url ?? '').split('?')[0]!;
    if (path === '/api/report') {
      return req.method === 'POST' ? report(req, res) : fail(res, 405, 'method not allowed', { allow: 'POST' });
    }
    if (path === '/api/trend') {
      if (req.method !== 'GET') return fail(res, 405, 'method not allowed', { allow: 'GET' });
      try {
        return sendJson(res, 200, await trend());
      } catch {
        return fail(res, 503, 'trend unavailable');
      }
    }
    const file = files.get(path);
    if (!file) return fail(res, 404, 'not found');
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
    let data: Buffer;
    try {
      data = await readFile(file.file);
    } catch {
      return fail(res, 404, 'not found');
    }
    send(res, 200, data, file.type);
  }

  return (req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, 'internal error');
      else res.destroy();
    });
  };
}

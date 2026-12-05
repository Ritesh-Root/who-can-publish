import { readdirSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { Facts } from '../core/facts.ts';
import { historySignals } from '../core/history.ts';
import { mapPool } from '../core/pool.ts';
import { buildReport } from '../core/report.ts';
import type { PackageRow } from '../core/report.ts';
import type { HistoryState, LockedPackage, VersionFacts } from '../core/types.ts';
import { isValidName, isValidVersion } from '../core/validate.ts';
import type { createBackfill } from './backfill.ts';
import type { Store, TrendPoint } from './store.ts';

export type Deps = {
  store: Store;
  backfill: ReturnType<typeof createBackfill>;
  facts: Facts;
  allowedHosts: string[];
  staticRoot: string;
  now?: () => number;
};

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_PACKAGES = 5000;
const LOOKUP_CONCURRENCY = 16; // the shared cap lives in the cached facts client
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_IPS = 100_000;
const TREND_CACHE_MS = 60_000;

const HEADERS = {
  'content-security-policy': "default-src 'self'",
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
export function clientIp(socketAddress: string | undefined, forwardedFor: string | undefined): string {
  const socket = socketAddress ?? 'unknown';
  if (socket !== '127.0.0.1' && socket !== '::ffff:127.0.0.1') return socket;
  const last = forwardedFor?.split(',').pop()?.trim();
  return last !== undefined && isIP(last) !== 0 ? last : socket;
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
  if (res.headersSent) return;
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
  for (const item of body.packages as unknown[]) {
    if (!isObject(item)) return null;
    const { name, version, hasInstallScript } = item;
    if (typeof name !== 'string' || typeof version !== 'string' || typeof hasInstallScript !== 'boolean') return null;
    if (!isValidName(name) || !isValidVersion(version)) return null;
    const key = `${name}@${version}`;
    const seen = byKey.get(key);
    if (seen) seen.hasInstallScript ||= hasInstallScript;
    else byKey.set(key, { name, version, hasInstallScript });
  }
  return [...byKey.values()];
}

export function createHandler(deps: Deps): (req: IncomingMessage, res: ServerResponse) => void {
  const { store, backfill, facts, allowedHosts, staticRoot } = deps;
  const now = deps.now ?? Date.now;
  const files = staticMap(staticRoot);

  const hits = new Map<string, { start: number; count: number }>();
  let lastPrune = now();
  // True when this request is over the limit. Counts every request, so a flood of bad ones is limited too.
  function limited(ip: string): boolean {
    const t = now();
    if (t - lastPrune >= RATE_WINDOW_MS) {
      lastPrune = t;
      for (const [k, v] of hits) if (t - v.start >= RATE_WINDOW_MS) hits.delete(k);
    }
    let entry = hits.get(ip);
    if (!entry || t - entry.start >= RATE_WINDOW_MS) {
      entry = { start: t, count: 0 };
      hits.delete(ip);
      hits.set(ip, entry);
      while (hits.size > RATE_MAX_IPS) hits.delete(hits.keys().next().value as string); // oldest first
    }
    return ++entry.count > RATE_LIMIT;
  }

  let trendCache: { at: number; points: TrendPoint[] } | undefined;
  async function trend(): Promise<TrendPoint[]> {
    if (trendCache && now() - trendCache.at < TREND_CACHE_MS) return trendCache.points;
    const points = await store.trend();
    trendCache = { at: now(), points };
    return points;
  }

  // A package is ready when the store holds rows for its name that include the locked version.
  // Anything else is pending and its name is queued; failure to ask the store means unavailable.
  async function historyFor(packages: PackageRow[]): Promise<HistoryState> {
    if (packages.length === 0) return { status: 'ready', signals: [] };
    const names = [...new Set(packages.map((p) => p.name))];
    let stored: Awaited<ReturnType<Store['history']>>;
    let unavailable: Set<string>;
    try {
      [stored, unavailable] = await Promise.all([store.history(names), store.unavailable(names)]);
    } catch {
      return { status: 'unavailable' };
    }
    const signals = [];
    const pendingNames = new Set<string>();
    let pending = 0;
    let skipped = 0;
    for (const p of packages) {
      if (unavailable.has(p.name)) {
        skipped++;
        continue;
      }
      const rows = stored.get(p.name);
      if (!rows || !rows.some((r) => r.version === p.version)) {
        pending++;
        pendingNames.add(p.name);
        continue;
      }
      signals.push(...historySignals(p, rows));
    }
    if (pending > 0) {
      backfill.enqueue([...pendingNames]);
      return { status: 'pending', pendingPackages: pending };
    }
    return skipped > 0 ? { status: 'ready', signals, unavailablePackages: skipped } : { status: 'ready', signals };
  }

  async function report(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (limited(clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'] as string | undefined))) {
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

    const versions = new Map<string, Lookup>();
    const results = await mapPool(locked, LOOKUP_CONCURRENCY, (p) => facts.version(p.name, p.version));
    locked.forEach((p, i) => versions.set(`${p.name}@${p.version}`, results[i]!));

    // Collaborators only for names with at least one version the registry knows.
    const names = [...new Set(locked.filter((p) => typeof versions.get(`${p.name}@${p.version}`) === 'object').map((p) => p.name))];
    const collabs = await mapPool(names, LOOKUP_CONCURRENCY, (n) => facts.collaborators(n));
    const collaborators = new Map(names.map((n, i) => [n, collabs[i]!]));

    // The page only sends packages, so lockfile-level counts are zero here; it overlays its own.
    const parsed = { packages: locked, skipped: { nonRegistry: 0, bundled: 0, invalid: 0 }, mismatched: 0 };
    const base = buildReport({ parsed, versions, collaborators, history: { status: 'unavailable' } });
    sendJson(res, 200, { ...base, history: await historyFor(base.packages) });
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
    if (req.method !== 'GET') return fail(res, 405, 'method not allowed', { allow: 'GET' });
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

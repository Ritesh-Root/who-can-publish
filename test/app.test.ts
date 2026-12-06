import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { clientIp, createHandler, ipKey } from '../src/server/app.ts';
import { historySignals } from '../src/core/history.ts';
import { factsFromRows } from './facts-helper.ts';
import type { Facts } from '../src/core/facts.ts';
import type { Store, TrendPoint } from '../src/server/store.ts';
import type { createBackfill } from '../src/server/backfill.ts';
import type { PublishRow, VersionFacts } from '../src/core/types.ts';
import type { Report } from '../src/core/report.ts';

type Backfill = ReturnType<typeof createBackfill>;
type Item = { name: string; version: string; hasInstallScript: boolean };

const PKGS: Item[] = [
  { name: 'a', version: '1.0.0', hasInstallScript: false },
  { name: 'b', version: '2.0.0', hasInstallScript: false },
  { name: '@s/c', version: '3.0.0', hasInstallScript: false },
];

const row = (name: string, version: string, at: string, publisher: string, trusted = false): PublishRow => ({
  name, version, publishedAt: at, publisher, trusted, provenance: false, installScript: false,
});

type Opts = {
  history?: Map<string, PublishRow[]>;
  unavailable?: Set<string>;
  historyThrows?: boolean;
  historyDelayMs?: number; // every store.historyFacts call resolves this much later
  historyFailOnCall?: number; // 1-based: that store.historyFacts call throws
  unavailableThrows?: boolean;
  trend?: TrendPoint[];
  trendThrows?: boolean;
  notFound?: Set<string>;
  failed?: Set<string>;
  now?: () => number;
  staticRoot?: string;
  peekCached?: Set<string>; // "name@version" the facts client reports as cached (peek returns a fact)
  peekOnce?: boolean; // peek answers each key only once, as if the entry were evicted right after
  blockNames?: Set<string>; // facts.version for these names waits for release()
  throwNames?: Set<string>; // facts.version throws for these
  blockCollabNames?: Set<string>; // same for facts.collaborators
  hang?: boolean; // every store promise never settles
  deadlineMs?: number;
  storeTimeoutMs?: number;
  trustProxy?: boolean;
};

async function start(o: Opts = {}) {
  const factCalls: string[] = [];
  const enqueued: string[][] = [];
  const historyCalls: string[][] = [];
  const historyPairs: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let trendCalls = 0;
  const never = <T>() => new Promise<T>(() => {});
  const peeked = new Set<string>();
  const facts: Facts & { peek?: (name: string, version: string) => VersionFacts | 'not-found' | undefined } = {
    ...(o.peekCached
      ? {
          peek: (n: string, v: string): VersionFacts | undefined => {
            const key = `${n}@${v}`;
            if (!o.peekCached!.has(key) || (o.peekOnce && peeked.has(key))) return undefined;
            peeked.add(key);
            return { name: n, version: v, publisher: 'cached', trusted: false, provenance: false, installScript: false };
          },
        }
      : {}),
    async version(name, version) {
      factCalls.push(`v:${name}@${version}`);
      if (o.throwNames?.has(name)) throw new Error('boom');
      if (o.blockNames?.has(name)) await gate;
      if (o.notFound?.has(name)) return 'not-found';
      if (o.failed?.has(name)) return 'failed';
      return { name, version, publisher: 'pub', trusted: false, provenance: false, installScript: false } satisfies VersionFacts;
    },
    async collaborators(name) {
      factCalls.push(`c:${name}`);
      if (o.blockCollabNames?.has(name)) await gate;
      if (o.notFound?.has(name)) return 'not-found';
      return ['alice', 'bob'];
    },
  };
  const store: Store = {
    async historyFacts(pairs) {
      const names = [...new Set(pairs.map((p) => p.name))];
      historyCalls.push(names);
      historyPairs.push(pairs.map((p) => `${p.name}@${p.version}`));
      if (o.historyFailOnCall === historyCalls.length) throw new Error('db down secret-host');
      if (o.hang) return never();
      if (o.historyDelayMs) await new Promise((r) => setTimeout(r, o.historyDelayMs));
      if (o.historyThrows) throw new Error('db down secret-host');
      return factsFromRows(pairs, new Map([...(o.history ?? new Map())].filter(([n]) => names.includes(n))));
    },
    async unavailable(names) {
      if (o.hang) return never();
      if (o.unavailableThrows) throw new Error('db down secret-host');
      return new Set(names.filter((n) => o.unavailable?.has(n)));
    },
    saveHistory: async () => {},
    markUnavailable: async () => {},
    async trend() {
      trendCalls++;
      if (o.hang) return never();
      if (o.trendThrows) throw new Error('db down secret-host');
      return o.trend ?? [];
    },
  };
  const backfill: Backfill = { enqueue: (names) => void enqueued.push([...names]), inFlight: () => 0, idle: async () => {} };
  const allowedHosts: string[] = [];
  const server = http.createServer(
    createHandler({ store, backfill, facts, allowedHosts, staticRoot: o.staticRoot ?? '/nonexistent-static-root', now: o.now, deadlineMs: o.deadlineMs, storeTimeoutMs: o.storeTimeoutMs, trustProxy: o.trustProxy }),
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  allowedHosts.push(`127.0.0.1:${port}`);
  const url = `http://127.0.0.1:${port}`;
  return {
    url, port, factCalls, enqueued, historyCalls, historyPairs, release, trendCalls: () => trendCalls,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
    post: (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${url}/api/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
  };
}

async function withServer(o: Opts, fn: (s: Awaited<ReturnType<typeof start>>) => Promise<void>) {
  const s = await start(o);
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}

type Raw = { status: number; headers: http.IncomingHttpHeaders; body: string };
// node:http client: lets tests set Host, send chunked bodies and keep ".." in paths.
function raw(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; chunks?: (Buffer | string)[] }): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path, headers: opts.headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', reject);
    for (const c of opts.chunks ?? []) req.write(c);
    req.end();
  });
}

test('valid 3-package body returns a Report; history is pending and exactly the not-ready names are enqueued', async () => {
  await withServer({}, async (s) => {
    const res = await s.post({ packages: PKGS });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    const report = (await res.json()) as Report;
    assert.equal(report.totals.packages, 3);
    assert.equal(report.totals.accounts, 2);
    assert.equal(report.totals.nonRegistry + report.totals.bundled + report.totals.invalid + report.totals.mismatched, 0);
    assert.deepEqual(report.history, { status: 'pending', pendingPackages: 3 });
    assert.deepEqual(s.enqueued, [['a', 'b', '@s/c']]);
  });
});

test('store has rows for all names: history is ready with signals from historySignals', async () => {
  const aRows = [row('a', '0.9.0', '2024-01-01T00:00:00.000Z', 'x', true), row('a', '1.0.0', '2024-02-01T00:00:00.000Z', 'y')];
  const history = new Map<string, PublishRow[]>([
    ['a', aRows],
    ['b', [row('b', '2.0.0', '2024-01-01T00:00:00.000Z', 'p')]],
    ['@s/c', [row('@s/c', '3.0.0', '2024-01-01T00:00:00.000Z', 'q')]],
  ]);
  const expected = historySignals({ name: 'a', version: '1.0.0' }, aRows);
  assert.equal(expected.length, 2);
  await withServer({ history }, async (s) => {
    const report = (await (await s.post({ packages: PKGS })).json()) as Report;
    assert.deepEqual(report.history, { status: 'ready', signals: expected });
    assert.deepEqual(s.enqueued, []);
  });
});

test('R18: a locked version newer than the stored history is pending and re-enqueued, never ready with zero signals', async () => {
  const history = new Map<string, PublishRow[]>([
    ['a', [row('a', '0.9.0', '2024-01-01T00:00:00.000Z', 'x')]], // stored history stops before 1.0.0
    ['b', [row('b', '2.0.0', '2024-01-01T00:00:00.000Z', 'p')]],
    ['@s/c', [row('@s/c', '3.0.0', '2024-01-01T00:00:00.000Z', 'q')]],
  ]);
  await withServer({ history }, async (s) => {
    const report = (await (await s.post({ packages: PKGS })).json()) as Report;
    assert.deepEqual(report.history, { status: 'pending', pendingPackages: 1 });
    assert.deepEqual(s.enqueued, [['a']]);
  });
});

test('names known to the store with an empty row list are pending too', async () => {
  await withServer({ history: new Map([['a', []]]) }, async (s) => {
    const report = (await (await s.post({ packages: [PKGS[0]!] })).json()) as Report;
    assert.deepEqual(report.history, { status: 'pending', pendingPackages: 1 });
    assert.deepEqual(s.enqueued, [['a']]);
  });
});

test('R22: unavailable names are not enqueued, never block readiness and give no signals', async () => {
  const history = new Map<string, PublishRow[]>([
    ['b', [row('b', '2.0.0', '2024-01-01T00:00:00.000Z', 'p')]],
    ['@s/c', [row('@s/c', '3.0.0', '2024-01-01T00:00:00.000Z', 'q')]],
  ]);
  await withServer({ history, unavailable: new Set(['a']) }, async (s) => {
    const report = (await (await s.post({ packages: PKGS })).json()) as Report;
    assert.deepEqual(report.history, { status: 'ready', signals: [], unavailablePackages: 1 });
    assert.deepEqual(s.enqueued, []);
  });
  await withServer({ unavailable: new Set(['a']) }, async (s) => {
    const report = (await (await s.post({ packages: PKGS })).json()) as Report;
    assert.deepEqual(report.history, { status: 'pending', pendingPackages: 2 });
    assert.deepEqual(s.enqueued, [['b', '@s/c']]);
  });
});

test('R23: store.historyFacts or store.unavailable throwing gives history unavailable, still 200, nothing enqueued, no details', async () => {
  for (const o of [{ historyThrows: true }, { unavailableThrows: true }]) {
    await withServer(o, async (s) => {
      const res = await s.post({ packages: PKGS });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.ok(!text.includes('secret-host'));
      assert.deepEqual((JSON.parse(text) as Report).history, { status: 'unavailable' });
      assert.deepEqual(s.enqueued, []);
    });
  }
});

test('R23: store.trend throwing gives 503 with a fixed message', async () => {
  await withServer({ trendThrows: true }, async (s) => {
    const res = await fetch(`${s.url}/api/trend`);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), '{"error":"trend unavailable"}');
  });
});

test('GET /api/trend returns the store points', async () => {
  const trend: TrendPoint[] = [{ week: '2024-01-01T00:00:00.000Z', total: 10, trusted: 4 }];
  await withServer({ trend }, async (s) => {
    const res = await fetch(`${s.url}/api/trend`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), trend);
  });
});

test('R16: 404d and failed names are never enqueued', async () => {
  await withServer({ notFound: new Set(['b']), failed: new Set(['@s/c']) }, async (s) => {
    const report = (await (await s.post({ packages: PKGS })).json()) as Report;
    assert.equal(report.totals.notFound, 1);
    assert.equal(report.totals.failed, 1);
    assert.deepEqual(report.history, { status: 'pending', pendingPackages: 1 });
    assert.deepEqual(s.enqueued, [['a']]);
  });
});

test('duplicate name@version entries are looked up once, and hasInstallScript is OR-ed', async () => {
  await withServer({}, async (s) => {
    const body = { packages: [
      { name: 'a', version: '1.0.0', hasInstallScript: false },
      { name: 'a', version: '1.0.0', hasInstallScript: true },
      { name: 'a', version: '1.1.0', hasInstallScript: false },
    ] };
    const report = (await (await s.post(body)).json()) as Report;
    assert.equal(report.packages.length, 2);
    assert.equal(report.packages.find((p) => p.version === '1.0.0')?.installScript, true);
    assert.equal(report.packages.find((p) => p.version === '1.1.0')?.installScript, false);
    assert.deepEqual(s.factCalls.filter((c) => c.startsWith('v:')).sort(), ['v:a@1.0.0', 'v:a@1.1.0']);
    assert.equal(s.factCalls.filter((c) => c === 'c:a').length, 1);
  });
});

test('Host not in allowedHosts gets 421, compared case-insensitively and exactly', async () => {
  await withServer({}, async (s) => {
    for (const host of ['evil.example', `127.0.0.1:${s.port}.evil.example`, '127.0.0.1']) {
      const r = await raw(s.port, { path: '/api/trend', headers: { host } });
      assert.equal(r.status, 421, host);
    }
    const ok = await raw(s.port, { path: '/api/trend', headers: { host: `127.0.0.1:${s.port}`.toUpperCase() } });
    assert.equal(ok.status, 200);
  });
});

test('a content-length over 1 MB gets 413 before any body is read', async () => {
  await withServer({}, async (s) => {
    const r = await raw(s.port, {
      method: 'POST', path: '/api/report',
      headers: { 'content-type': 'application/json', 'content-length': String(1024 * 1024 + 1) },
    }); // no body is ever sent
    assert.equal(r.status, 413);
    assert.equal(r.body, '{"error":"body too large"}');
    assert.deepEqual(s.factCalls, []);
  });
});

test('a streamed body over 1 MB without content-length gets 413', async () => {
  await withServer({}, async (s) => {
    const chunk = Buffer.alloc(256 * 1024, 0x20);
    const r = await raw(s.port, {
      method: 'POST', path: '/api/report',
      headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      chunks: [chunk, chunk, chunk, chunk, chunk],
    }).catch((e: NodeJS.ErrnoException) => ({ status: 0, headers: {}, body: e.code ?? '' }));
    assert.equal(r.status, 413);
    assert.deepEqual(s.factCalls, []);
  });
});

test('a fully sent body over 1 MB gets 413', async () => {
  await withServer({}, async (s) => {
    const res = await s.post(' '.repeat(1024 * 1024 + 1));
    assert.equal(res.status, 413);
    assert.deepEqual(s.factCalls, []);
  });
});

test('5,001 items gets 400; 5,000 is accepted', async () => {
  await withServer({}, async (s) => {
    const mk = (n: number) => ({ packages: Array.from({ length: n }, (_, i) => ({ name: `p${i}`, version: '1.0.0', hasInstallScript: false })) });
    const bad = await s.post(mk(5001));
    assert.equal(bad.status, 400);
    assert.deepEqual(s.factCalls, []);
    assert.equal((await s.post(mk(5000))).status, 200);
  });
});

test('an invalid item fails the whole request with 400, before any facts call, and is never echoed', async () => {
  const bad: unknown[] = [
    { name: '../../x', version: '1.0.0', hasInstallScript: false },
    { name: 'evil<script>', version: '1.0.0', hasInstallScript: false },
    { name: 'a', version: 'latest', hasInstallScript: false },
    { name: 'a', version: '1.0.0' },
    { name: 'a', version: '1.0.0', hasInstallScript: 'yes' },
    { name: 5, version: '1.0.0', hasInstallScript: false },
    { name: 'a', version: 1, hasInstallScript: false },
    null,
    'a@1.0.0',
    [],
  ];
  await withServer({}, async (s) => {
    for (const item of bad) {
      const res = await s.post({ packages: [PKGS[0], item] });
      assert.equal(res.status, 400, JSON.stringify(item));
      const text = await res.text();
      assert.ok(!text.includes('script') && !text.includes('../'), text);
    }
    assert.deepEqual(s.factCalls, []);
  });
});

test('body shape: must be exactly { packages: [...] }', async () => {
  await withServer({}, async (s) => {
    for (const body of ['{"packages":"x"}', '{}', '[]', 'null', '"a"', '{"packages":[],"extra":1}', '{"packages":{"0":1}}']) {
      assert.equal((await s.post(body)).status, 400, body);
    }
    assert.equal((await s.post({ packages: [] })).status, 200);
  });
});

test('non-JSON gets 400', async () => {
  await withServer({}, async (s) => {
    assert.equal((await s.post('{not json')).status, 400);
    assert.equal((await s.post('')).status, 400);
  });
});

test('a content-type other than application/json gets 415; charset parameter is fine', async () => {
  await withServer({}, async (s) => {
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonx', '']) {
      const res = await s.post({ packages: PKGS }, { 'content-type': ct });
      assert.equal(res.status, 415, ct);
    }
    const res = await s.post({ packages: PKGS }, { 'content-type': 'Application/JSON; charset=utf-8' });
    assert.equal(res.status, 200);
  });
});

test('wrong methods get 405', async () => {
  await withServer({}, async (s) => {
    assert.equal((await fetch(`${s.url}/api/report`)).status, 405);
    assert.equal((await fetch(`${s.url}/api/trend`, { method: 'POST', body: '{}' })).status, 405);
    assert.equal((await fetch(`${s.url}/style.css`, { method: 'POST', body: '{}' })).status, 405);
  });
});

test('rate limit: the 11th report request from one IP within 60 s gets 429, and the window then resets', async () => {
  let t = 1_000_000;
  await withServer({ now: () => t }, async (s) => {
    for (let i = 0; i < 10; i++) assert.equal((await s.post({ packages: [] })).status, 200, `request ${i + 1}`);
    const limited = await s.post({ packages: [] });
    assert.equal(limited.status, 429);
    assert.equal(await limited.text(), '{"error":"rate limit exceeded"}');
    t += 60_000;
    assert.equal((await s.post({ packages: [] })).status, 200);
  });
});

test('rate limit keys on the last x-forwarded-for hop when the socket is loopback', async () => {
  await withServer({}, async (s) => {
    for (let i = 0; i < 10; i++) {
      const r = await s.post({ packages: [] }, { 'x-forwarded-for': `1.1.1.${i}, 9.9.9.9` });
      assert.equal(r.status, 200);
    }
    assert.equal((await s.post({ packages: [] }, { 'x-forwarded-for': 'spoofed, 9.9.9.9' })).status, 429);
    assert.equal((await s.post({ packages: [] }, { 'x-forwarded-for': '8.8.8.8' })).status, 200);
  });
});

test('clientIp: x-forwarded-for last hop only for a loopback socket, else the socket address', () => {
  assert.equal(clientIp('127.0.0.1', '1.2.3.4, 5.6.7.8'), '5.6.7.8');
  assert.equal(clientIp('::ffff:127.0.0.1', '5.6.7.8'), '5.6.7.8');
  assert.equal(clientIp('203.0.113.9', '5.6.7.8'), '203.0.113.9');
  assert.equal(clientIp('127.0.0.1', undefined), '127.0.0.1');
  assert.equal(clientIp('127.0.0.1', 'not-an-ip'), '127.0.0.1');
  assert.equal(clientIp(undefined, '5.6.7.8'), 'unknown');
});

test('rate limit ignores x-forwarded-for when trustProxy is false', async () => {
  await withServer({ trustProxy: false }, async (s) => {
    for (let i = 0; i < 10; i++) {
      const r = await s.post({ packages: [] }, { 'x-forwarded-for': `1.1.1.${i}` });
      assert.equal(r.status, 200);
    }
    assert.equal((await s.post({ packages: [] }, { 'x-forwarded-for': '8.8.8.8' })).status, 429);
  });
});

test('clientIp: trustProxy false always returns the socket address', () => {
  assert.equal(clientIp('127.0.0.1', '5.6.7.8', false), '127.0.0.1');
  assert.equal(clientIp('127.0.0.1', '5.6.7.8', true), '5.6.7.8');
  assert.equal(clientIp('127.0.0.1', '5.6.7.8'), '5.6.7.8');
});

function staticFixture() {
  const root = mkdtempSync(join(tmpdir(), 'wcp-static-'));
  for (const d of ['web', 'web/fonts', 'web/img', 'dist/web', 'dist/src/core']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'web/index.html'), '<!doctype html><title>x</title>');
  writeFileSync(join(root, 'web/style.css'), 'body{}');
  writeFileSync(join(root, 'web/notes.txt'), 'private');
  writeFileSync(join(root, 'dist/web/app.js'), 'export {}');
  writeFileSync(join(root, 'dist/web/app.js.map'), '{}');
  writeFileSync(join(root, 'dist/src/core/lockfile.js'), 'export const x = 1');
  writeFileSync(join(root, 'dist/src/core/notes.txt'), 'private');
  writeFileSync(join(root, 'web/fonts/body.woff2'), 'wOF2-bytes');
  writeFileSync(join(root, 'web/fonts/body.ttf'), 'ttf');
  writeFileSync(join(root, 'web/img/hero.webp'), 'webp-bytes');
  writeFileSync(join(root, 'web/img/mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(root, 'web/img/raw.png'), 'png');
  writeFileSync(join(root, '.env'), 'SECRET=1');
  return root;
}

test('static files: exact allowlist with content types, query stripped', async () => {
  const root = staticFixture();
  try {
    await withServer({ staticRoot: root }, async (s) => {
      const get = (path: string) => raw(s.port, { path, headers: { host: `127.0.0.1:${s.port}` } });
      const index = await get('/');
      assert.equal(index.status, 200);
      assert.match(String(index.headers['content-type']), /^text\/html/);
      assert.equal(index.body, '<!doctype html><title>x</title>');
      assert.equal((await get('/index.html')).body, index.body);
      assert.equal((await get('/index.html?v=1')).status, 200);
      const css = await get('/style.css');
      assert.match(String(css.headers['content-type']), /^text\/css/);
      const app = await get('/web/app.js');
      assert.match(String(app.headers['content-type']), /^text\/javascript/);
      assert.equal(app.body, 'export {}');
      assert.equal((await get('/src/core/lockfile.js')).body, 'export const x = 1');
      for (const p of ['/web/notes.txt', '/web/app.js.map', '/src/core/notes.txt', '/web/index.html', '/.env', '/dist/web/app.js', '/src/core/missing.js', '/web/', '/src/core/']) {
        assert.equal((await get(p)).status, 404, p);
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R25: fonts and images are served from the exact allowlist with the right content types', async () => {
  const root = staticFixture();
  try {
    await withServer({ staticRoot: root }, async (s) => {
      const font = await raw(s.port, { path: '/fonts/body.woff2' });
      assert.equal(font.status, 200);
      assert.equal(font.headers['content-type'], 'font/woff2');
      assert.equal(font.body, 'wOF2-bytes');
      const webp = await raw(s.port, { path: '/img/hero.webp' });
      assert.equal(webp.headers['content-type'], 'image/webp');
      const svg = await raw(s.port, { path: '/img/mark.svg?x=1' });
      assert.equal(svg.headers['content-type'], 'image/svg+xml');
      for (const p of ['/fonts/../x', '/fonts/../.env', '/fonts/%2e%2e/.env', '/fonts/body.ttf', '/img/raw.png', '/fonts/', '/img/', '/web/fonts/body.woff2']) {
        assert.equal((await raw(s.port, { path: p })).status, 404, p);
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('path traversal attempts get 404', async () => {
  const root = staticFixture();
  try {
    await withServer({ staticRoot: root }, async (s) => {
      for (const p of ['/src/core/../../.env', '/src/core/%2e%2e/%2e%2e/.env', '/web/..%2f.env', '/%2e%2e/.env', '/src/core/lockfile.js%00.txt', '//etc/passwd', '/src/core/lockfile.js/']) {
        const r = await raw(s.port, { path: p });
        assert.equal(r.status, 404, p);
        assert.ok(!r.body.includes('SECRET'));
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('static files added after startup are not served', async () => {
  const root = staticFixture();
  try {
    await withServer({ staticRoot: root }, async (s) => {
      writeFileSync(join(root, 'dist/web/late.js'), 'export {}');
      assert.equal((await raw(s.port, { path: '/web/late.js' })).status, 404);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a mapped static file that is missing on disk gets 404', async () => {
  await withServer({}, async (s) => {
    assert.equal((await fetch(`${s.url}/`)).status, 404);
  });
});

test('HEAD on a static route matches GET (status, headers) with no body; other methods stay 405', async () => {
  const root = staticFixture();
  try {
    await withServer({ staticRoot: root }, async (s) => {
      const headers = { host: `127.0.0.1:${s.port}` };
      for (const path of ['/', '/style.css', '/web/app.js', '/fonts/body.woff2']) {
        const get = await raw(s.port, { path, headers });
        const head = await raw(s.port, { method: 'HEAD', path, headers });
        assert.equal(head.status, 200, path);
        assert.equal(head.body, '', path);
        // `date` differs when the two requests straddle a second boundary.
        assert.deepEqual({ ...head.headers, date: undefined }, { ...get.headers, date: undefined }, path);
        assert.equal(head.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      }
      assert.equal((await raw(s.port, { method: 'HEAD', path: '/nope', headers })).status, 404);
      assert.equal((await raw(s.port, { method: 'HEAD', path: '/api/report', headers })).status, 405);
      assert.equal((await raw(s.port, { method: 'POST', path: '/style.css', headers, chunks: ['{}'] })).status, 405);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('security headers are set on every response', async () => {
  const root = staticFixture();
  try {
    await withServer({ staticRoot: root }, async (s) => {
      const hostHeader = { host: `127.0.0.1:${s.port}` };
      const responses = [
        await raw(s.port, { path: '/', headers: hostHeader }),
        await raw(s.port, { path: '/nope', headers: hostHeader }),
        await raw(s.port, { path: '/api/trend', headers: hostHeader }),
        await raw(s.port, { path: '/api/trend', headers: { host: 'evil.example' } }),
        await raw(s.port, { method: 'POST', path: '/api/report', headers: { ...hostHeader, 'content-type': 'text/plain' }, chunks: ['x'] }),
      ];
      assert.deepEqual(responses.map((r) => r.status), [200, 404, 200, 421, 415]);
      for (const r of responses) {
        assert.equal(r.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        assert.equal(r.headers['x-content-type-options'], 'nosniff');
        assert.equal(r.headers['referrer-policy'], 'no-referrer');
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('no logging: a 404-ing package name never reaches console.log or console.error', async () => {
  const lines: string[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  try {
    await withServer({ notFound: new Set(['ghost-pkg-xyz']), historyThrows: true }, async (s) => {
      const res = await s.post({ packages: [...PKGS, { name: 'ghost-pkg-xyz', version: '9.9.9', hasInstallScript: false }] });
      assert.equal(res.status, 200);
      await s.post('{"packages":[{"name":"ghost-pkg-xyz"');
    });
  } finally {
    Object.assign(console, saved);
  }
  assert.ok(!lines.join('\n').includes('ghost-pkg-xyz'), lines.join('\n'));
  assert.ok(!lines.join('\n').includes('secret-host'));
});

const many = (n: number, prefix = 'p'): Item[] => Array.from({ length: n }, (_, i) => ({ name: `${prefix}${i}`, version: '1.0.0', hasInstallScript: false }));
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), 'condition not reached');
};

test('R28a: uncached lookups are budgeted at 5,000 per rolling 10 minutes per client, before any lookup', async () => {
  let t = 1_000_000;
  await withServer({ now: () => t }, async (s) => {
    assert.equal((await s.post({ packages: many(3000) })).status, 200);
    t += 5 * 60_000;
    assert.equal((await s.post({ packages: many(2000, 'q') })).status, 200);
    const before = s.factCalls.length;
    const over = await s.post({ packages: many(1, 'r') });
    assert.equal(over.status, 429);
    assert.equal(await over.text(), '{"error":"too many new packages, try again later"}');
    assert.equal(s.factCalls.length, before, 'no lookup after the refusal');
    // The first 3,000 age out of the window.
    t += 5 * 60_000;
    assert.equal((await s.post({ packages: many(3000, 'z') })).status, 200);
  });
});

test('R28a: cached packages are not charged, and each client has its own budget', async () => {
  const cached = new Set(many(5000).map((p) => `${p.name}@${p.version}`));
  await withServer({ peekCached: cached }, async (s) => {
    for (let i = 0; i < 3; i++) assert.equal((await s.post({ packages: many(5000) })).status, 200);
    assert.deepEqual(s.factCalls.filter((c) => c.startsWith('v:')), [], 'peeked packages never reach facts.version');
    assert.equal((await s.post({ packages: many(5000, 'new') })).status, 200); // charged 5,000, exactly the budget
    assert.equal((await s.post({ packages: many(1, 'more') })).status, 429);
    assert.equal((await s.post({ packages: many(1, 'more') }, { 'x-forwarded-for': '8.8.8.8' })).status, 200);
  });
});

test('R28b: at most 8 report requests run at once; the 9th gets 503 with retry-after', async () => {
  await withServer({ blockNames: new Set(['p0']) }, async (s) => {
    const running = Array.from({ length: 8 }, (_, i) => s.post({ packages: many(1) }, { 'x-forwarded-for': `1.1.1.${i}` }));
    await until(() => s.factCalls.length === 8);
    const ninth = await s.post({ packages: many(1) }, { 'x-forwarded-for': '1.1.1.9' });
    assert.equal(ninth.status, 503);
    assert.equal(ninth.headers.get('retry-after'), '5');
    assert.equal(await ninth.text(), '{"error":"server busy, try again shortly"}');
    s.release();
    for (const r of await Promise.all(running)) assert.equal(r.status, 200);
    assert.equal((await s.post({ packages: many(1) }, { 'x-forwarded-for': '1.1.1.10' })).status, 200);
  });
});

test('R28c: a client that disconnects stops further lookups and frees its slot', async () => {
  await withServer({ blockNames: new Set(many(40).map((p) => p.name)) }, async (s) => {
    const ac = new AbortController();
    const gone = fetch(`${s.url}/api/report`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ packages: many(40) }), signal: ac.signal,
    }).catch(() => 'aborted');
    await until(() => s.factCalls.length === 16);
    ac.abort();
    assert.equal(await gone, 'aborted');
    await new Promise((r) => setTimeout(r, 50)); // let the server see the closed socket
    s.release();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.factCalls.length, 16, 'the 24 packages not yet started were never looked up');
  });
});

test('R28c: the deadline ends the request with unstarted and unfinished packages counted as failed', async () => {
  await withServer({ deadlineMs: 80, blockNames: new Set(many(40).map((p) => p.name)) }, async (s) => {
    const started = Date.now();
    const res = await s.post({ packages: many(40) });
    assert.ok(Date.now() - started < 3000);
    assert.equal(res.status, 200);
    const report = (await res.json()) as Report;
    assert.equal(report.totals.failed, 40);
    assert.equal(report.totals.packages, 0);
    assert.ok(s.factCalls.length <= 16);
    s.release();
  });
});

test('R28c: packages looked up before the deadline are kept', async () => {
  await withServer({ deadlineMs: 80, blockCollabNames: new Set(['slow']) }, async (s) => {
    const res = await s.post({ packages: [PKGS[0], { name: 'slow', version: '1.0.0', hasInstallScript: false }] });
    const report = (await res.json()) as Report;
    assert.equal(report.totals.packages, 1);
    assert.equal(report.totals.failed, 1);
    s.release();
  });
});

test('R29: IPv6 clients are keyed on the /64 and IPv4-mapped addresses on the IPv4 address', async () => {
  assert.equal(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), ipKey('2001:DB8:1:2::1'));
  assert.equal(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:2:ffff:ffff:ffff:ffff'));
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:2:2::1'));
  assert.equal(ipKey('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('::ffff:102:304'), '1.2.3.4');
  assert.equal(ipKey('1.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('::1'), ipKey('0:0:0:0:1::5'));
  assert.equal(ipKey('unknown'), 'unknown');
  await withServer({}, async (s) => {
    for (let i = 0; i < 10; i++) {
      assert.equal((await s.post({ packages: [] }, { 'x-forwarded-for': `2001:db8:1:2::${i + 1}` })).status, 200);
    }
    assert.equal((await s.post({ packages: [] }, { 'x-forwarded-for': '2001:db8:1:2:dead:beef::1' })).status, 429);
    assert.equal((await s.post({ packages: [] }, { 'x-forwarded-for': '2001:db8:1:3::1' })).status, 200);
  });
});

test('R29: the lookup budget is shared across a /64 too', async () => {
  await withServer({}, async (s) => {
    assert.equal((await s.post({ packages: many(5000) }, { 'x-forwarded-for': '2001:db8:1:2::1' })).status, 200);
    assert.equal((await s.post({ packages: many(1, 'n') }, { 'x-forwarded-for': '2001:db8:1:2::2' })).status, 429);
  });
});

test('R30: a store that never answers gives history unavailable (POST) and 503 (trend) within the timeout', async () => {
  await withServer({ hang: true, storeTimeoutMs: 50 }, async (s) => {
    const started = Date.now();
    const res = await s.post({ packages: PKGS });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as Report).history, { status: 'unavailable' });
    assert.deepEqual(s.enqueued, []);
    const trend = await fetch(`${s.url}/api/trend`);
    assert.equal(trend.status, 503);
    assert.equal(await trend.text(), '{"error":"trend unavailable"}');
    assert.ok(Date.now() - started < 3000);
  });
});

test('R30: concurrent trend callers share one query and a failure is remembered for 10 s', async () => {
  let t = 1_000_000;
  await withServer({ now: () => t, trendThrows: true }, async (s) => {
    const codes = await Promise.all([1, 2, 3].map(async () => (await fetch(`${s.url}/api/trend`)).status));
    assert.deepEqual(codes, [503, 503, 503]);
    assert.equal(s.trendCalls(), 1);
    t += 9_999;
    assert.equal((await fetch(`${s.url}/api/trend`)).status, 503);
    assert.equal(s.trendCalls(), 1, 'remembered failure: no query');
    t += 1;
    assert.equal((await fetch(`${s.url}/api/trend`)).status, 503);
    assert.equal(s.trendCalls(), 2);
  });
});

test('R32: when no package made it into the report, history is unavailable, not ready', async () => {
  for (const o of [{ failed: new Set(['a', 'b', '@s/c']) }, { notFound: new Set(['a', 'b', '@s/c']) }]) {
    await withServer(o, async (s) => {
      const report = (await (await s.post({ packages: PKGS })).json()) as Report;
      assert.equal(report.totals.packages, 0);
      assert.deepEqual(report.history, { status: 'unavailable' });
      assert.deepEqual(s.enqueued, []);
    });
  }
});

test('R34: at most 2 report requests in progress per client; the 3rd gets 429 before any lookup', async () => {
  await withServer({ blockNames: new Set(['p0']) }, async (s) => {
    const same = { 'x-forwarded-for': '9.9.9.1' };
    const running = [s.post({ packages: many(1) }, same), s.post({ packages: many(1) }, same)];
    await until(() => s.factCalls.length === 2);
    const third = await s.post({ packages: many(1, 'q') }, same);
    assert.equal(third.status, 429);
    assert.equal(await third.text(), '{"error":"too many requests in progress"}');
    assert.equal(s.factCalls.length, 2, 'no lookup for the refused request');
    // Another client is unaffected, and so is the same /64.
    const other = s.post({ packages: many(1, 'o') }, { 'x-forwarded-for': '9.9.9.2' });
    assert.equal((await other).status, 200);
    assert.equal((await s.post({ packages: many(1, 'r') }, { 'x-forwarded-for': '2001:db8::1' })).status, 200);
    s.release();
    for (const r of await Promise.all(running)) assert.equal(r.status, 200);
    assert.equal((await s.post({ packages: many(1, 's') }, same)).status, 200);
  });
});

test('R34: every exit path releases the per-client slot', async () => {
  await withServer({}, async (s) => {
    assert.equal((await s.post({ packages: many(5000) })).status, 200); // spends the whole budget
    for (let i = 0; i < 4; i++) {
      const r = await s.post({ packages: many(1, `x${i}`) });
      assert.equal(r.status, 429);
      assert.equal(await r.text(), '{"error":"too many new packages, try again later"}', `refusal ${i + 1}`);
    }
  });
});

test('R35: the lookup budget keys IPv6 on the /56 while rate limits stay per /64', async () => {
  assert.equal(ipKey('2001:db8:1:200::1', 56), ipKey('2001:db8:1:2ff:aaaa::9', 56));
  assert.notEqual(ipKey('2001:db8:1:200::1', 56), ipKey('2001:db8:1:300::1', 56));
  assert.notEqual(ipKey('2001:db8:1:200::1', 56), ipKey('2001:db8:2:200::1', 56));
  assert.notEqual(ipKey('2001:db8:1:200::1'), ipKey('2001:db8:1:201::1'));
  assert.equal(ipKey('::ffff:1.2.3.4', 56), '1.2.3.4');
  assert.equal(ipKey('1.2.3.4', 56), '1.2.3.4');
  await withServer({}, async (s) => {
    const a = { 'x-forwarded-for': '2001:db8:1:200::1' };
    const b = { 'x-forwarded-for': '2001:db8:1:201::1' }; // same /56, different /64
    assert.equal((await s.post({ packages: many(5000) }, a)).status, 200);
    for (let i = 0; i < 9; i++) assert.equal((await s.post({ packages: [] }, a)).status, 200);
    assert.equal(await (await s.post({ packages: [] }, a)).text(), '{"error":"rate limit exceeded"}');
    // B has its own rate counter (so no rate-limit answer) but shares A's spent budget.
    const refused = await s.post({ packages: many(1, 'n') }, b);
    assert.equal(refused.status, 429);
    assert.equal(await refused.text(), '{"error":"too many new packages, try again later"}');
    assert.equal((await s.post({ packages: [] }, b)).status, 200);
    // A different /56 has a fresh budget.
    assert.equal((await s.post({ packages: many(1, 'm') }, { 'x-forwarded-for': '2001:db8:1:300::1' })).status, 200);
  });
});

test('a lookup that throws ends the request with 500 and stops the remaining lookups', async () => {
  const blocked = new Set(many(40).map((p) => p.name));
  blocked.delete('p0');
  await withServer({ throwNames: new Set(['p0']), blockNames: blocked }, async (s) => {
    const res = await s.post({ packages: many(40) });
    assert.equal(res.status, 500);
    assert.equal(await res.text(), '{"error":"internal error"}');
    s.release();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.factCalls.length, 16, 'workers stopped once the request failed');
  });
});

test('R36a: the in-flight cap is keyed like the budget: two /64s in one /56 share 2 slots', async () => {
  await withServer({ blockNames: new Set(['p0', 'q0']) }, async (s) => {
    const a = { 'x-forwarded-for': '2001:db8:1:200::1' };
    const b = { 'x-forwarded-for': '2001:db8:1:201::1' }; // same /56, different /64
    const running = [s.post({ packages: many(1) }, a), s.post({ packages: many(1, 'q') }, b)];
    await until(() => s.factCalls.length === 2);
    for (const h of [a, b]) {
      const refused = await s.post({ packages: many(1, 'r') }, h);
      assert.equal(refused.status, 429);
      assert.equal(await refused.text(), '{"error":"too many requests in progress"}');
    }
    assert.equal(s.factCalls.length, 2);
    // A different /56 still gets through.
    assert.equal((await s.post({ packages: many(1, 's') }, { 'x-forwarded-for': '2001:db8:1:300::1' })).status, 200);
    s.release();
    for (const r of await Promise.all(running)) assert.equal(r.status, 200);
    assert.equal((await s.post({ packages: many(1, 't') }, a)).status, 200);
  });
});

test('R36b: a package peeked at charge time is used as peeked, even if the cache lost it before the lookup', async () => {
  const cached = new Set(['p0@1.0.0', 'p1@1.0.0']);
  await withServer({ peekCached: cached, peekOnce: true }, async (s) => {
    const res = await s.post({ packages: many(3) });
    assert.equal(res.status, 200);
    const report = (await res.json()) as Report;
    assert.deepEqual(report.packages.map((p) => [p.name, p.publisher]), [['p0', 'cached'], ['p1', 'cached'], ['p2', 'pub']]);
    assert.deepEqual(s.factCalls.filter((c) => c.startsWith('v:')), ['v:p2@1.0.0'], 'only the unpeeked package reaches facts.version');
  });
});

test('R36b: only packages without a peeked result are charged', async () => {
  const cached = new Set(many(4000).map((p) => `${p.name}@${p.version}`));
  await withServer({ peekCached: cached, peekOnce: true }, async (s) => {
    // 4,000 peeked + 1,000 new = 1,000 charged; a second client-sized batch of 4,000 new still fits.
    assert.equal((await s.post({ packages: [...many(4000), ...many(1000, 'n')] })).status, 200);
    assert.equal((await s.post({ packages: many(4000, 'm') })).status, 200);
    assert.equal((await s.post({ packages: many(1, 'z') })).status, 429);
  });
});

const versionsOf = (name: string, n: number): Item[] => Array.from({ length: n }, (_, i) => ({ name, version: `1.0.${i}`, hasInstallScript: false }));

test('S-H1: 51 distinct versions of one name gets 400; 50 is accepted', async () => {
  await withServer({}, async (s) => {
    const bad = await s.post({ packages: versionsOf('big', 51) });
    assert.equal(bad.status, 400);
    assert.equal(await bad.text(), '{"error":"invalid request body"}');
    assert.deepEqual(s.factCalls, []);
    assert.equal((await s.post({ packages: versionsOf('big', 50) })).status, 200);
    // Repeats of one version are one distinct version, so they do not count twice.
    assert.equal((await s.post({ packages: [...versionsOf('dup', 50), ...versionsOf('dup', 50)] })).status, 200);
  });
});

const twoRows = (n: string) => [row(n, '0.9.0', '2024-01-01T00:00:00.000Z', 'x', true), row(n, '1.0.0', '2024-02-01T00:00:00.000Z', 'y')];

test('R44: history is read in batches of 250 names and the report is unchanged', async () => {
  const items = many(600);
  const history = new Map(items.map((p) => [p.name, twoRows(p.name)]));
  await withServer({ history }, async (s) => {
    const res = await s.post({ packages: items });
    assert.equal(res.status, 200);
    const report = (await res.json()) as Report;
    assert.deepEqual(s.historyCalls.map((c) => c.length), [250, 250, 100]);
    assert.deepEqual(s.historyCalls.flat(), items.map((p) => p.name));
    // R49: the store is asked for each locked (name, version), never for whole histories.
    assert.deepEqual(s.historyPairs.flat(), items.map((p) => `${p.name}@${p.version}`));
    const expected = items.flatMap((p) => historySignals(p, twoRows(p.name)));
    assert.equal(expected.length, 1200);
    assert.deepEqual(report.history, { status: 'ready', signals: expected });
  });
});

test('R44: one batch failing makes history unavailable and enqueues nothing', async () => {
  await withServer({ historyFailOnCall: 2 }, async (s) => {
    const res = await s.post({ packages: many(600) });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as Report).history, { status: 'unavailable' });
    assert.deepEqual(s.enqueued, []);
  });
});

test('R45: a 5th concurrent request from one IPv6 /48 spread over different /56s gets 429', async () => {
  assert.equal(ipKey('2001:db8:1:200::1', 48), ipKey('2001:db8:1:ff00::9', 48));
  assert.notEqual(ipKey('2001:db8:1::1', 48), ipKey('2001:db8:2::1', 48));
  assert.equal(ipKey('1.2.3.4', 48), '1.2.3.4');
  await withServer({ blockNames: new Set(['p0', 'q0', 'r0', 's0']) }, async (s) => {
    const at = (net: string) => ({ 'x-forwarded-for': `2001:db8:1:${net}::1` });
    const running = [
      s.post({ packages: many(1) }, at('100')),
      s.post({ packages: many(1, 'q') }, at('200')),
      s.post({ packages: many(1, 'r') }, at('300')),
      s.post({ packages: many(1, 's') }, at('400')),
    ];
    await until(() => s.factCalls.length === 4);
    const fifth = await s.post({ packages: many(1, 't') }, at('500'));
    assert.equal(fifth.status, 429);
    assert.equal(await fifth.text(), '{"error":"too many requests in progress"}');
    assert.equal(s.factCalls.length, 4, 'no lookup for the refused request');
    // Another /48 is unaffected.
    assert.equal((await s.post({ packages: many(1, 'u') }, { 'x-forwarded-for': '2001:db8:2:100::1' })).status, 200);
    s.release();
    for (const r of await Promise.all(running)) assert.equal(r.status, 200);
    assert.equal((await s.post({ packages: many(1, 'v') }, at('500'))).status, 200);
  });
});

test('R45: the server-wide budget of 20,000 uncached lookups per 10 minutes gives 503 once spent', async () => {
  let t = 5_000_000;
  await withServer({ now: () => t }, async (s) => {
    for (let i = 0; i < 4; i++) assert.equal((await s.post({ packages: many(5000, `c${i}_`) }, { 'x-forwarded-for': `7.7.7.${i}` })).status, 200);
    const before = s.factCalls.length;
    const over = await s.post({ packages: many(1, 'late') }, { 'x-forwarded-for': '7.7.7.9' });
    assert.equal(over.status, 503);
    assert.equal(over.headers.get('retry-after'), '60');
    assert.equal(await over.text(), '{"error":"server busy, try again later"}');
    assert.equal(s.factCalls.length, before, 'no lookup after the refusal');
    // Cached packages need no budget, and the window frees up with time.
    t += 10 * 60_000 + 1;
    assert.equal((await s.post({ packages: many(1, 'late') }, { 'x-forwarded-for': '7.7.7.9' })).status, 200);
  });
});

test('R46: one request enqueues at most 500 not-ready names; the next poll enqueues more', async () => {
  await withServer({}, async (s) => {
    const items = many(1200);
    const first = (await (await s.post({ packages: items })).json()) as Report;
    assert.deepEqual(first.history, { status: 'pending', pendingPackages: 1200 });
    assert.equal(s.enqueued.length, 1);
    assert.deepEqual(s.enqueued[0], items.slice(0, 500).map((p) => p.name));
    const second = (await (await s.post({ packages: items })).json()) as Report;
    assert.deepEqual(second.history, { status: 'pending', pendingPackages: 1200 });
    assert.deepEqual(s.enqueued[1], items.slice(500, 1000).map((p) => p.name));
  });
});

test('R46: a rolling 24 h quota of 5,000 new names; once spent, names without history are unavailable, and it resets', async () => {
  let t = 9_000_000;
  await withServer({ now: () => t }, async (s) => {
    const post = (prefix: string, i: number) => s.post({ packages: many(500, prefix) }, { 'x-forwarded-for': `6.6.6.${i}` });
    for (let i = 0; i < 10; i++) {
      const report = (await (await post(`d${i}_`, i)).json()) as Report;
      assert.equal(report.history.status, 'pending', `request ${i}`);
    }
    assert.equal(s.enqueued.flat().length, 5000);
    // Quota is spent: nothing new is enqueued and the names count as unavailable, not pending forever.
    const spent = (await (await post('e_', 11)).json()) as Report;
    assert.deepEqual(spent.history, { status: 'ready', signals: [], unavailablePackages: 500 });
    assert.equal(s.enqueued.flat().length, 5000);
    // Names charged earlier stay pending (they are in the backfill's hands) and may be enqueued again.
    const again = (await (await post('d0_', 12)).json()) as Report;
    assert.deepEqual(again.history, { status: 'pending', pendingPackages: 500 });
    // After 24 h the quota is back.
    t += 24 * 3_600_000 + 1;
    const fresh = (await (await post('e_', 13)).json()) as Report;
    assert.deepEqual(fresh.history, { status: 'pending', pendingPackages: 500 });
    assert.equal(s.enqueued.at(-1)!.length, 500);
  });
});

test('R48: one client spending its 1,500 daily names does not block a second client; same /48 shares one quota', async () => {
  await withServer({}, async (s) => {
    const a = { 'x-forwarded-for': '2001:db8:1:100::1' };
    const post = (prefix: string, h: Record<string, string>) => s.post({ packages: many(500, prefix) }, h).then((r) => r.json() as Promise<Report>);
    for (let i = 0; i < 3; i++) assert.equal((await post(`a${i}_`, a)).history.status, 'pending', `request ${i}`);
    assert.equal(s.enqueued.flat().length, 1500);
    // A is over its quota: its unstored names are unavailable, never pending and never clean.
    assert.deepEqual((await post('a3_', a)).history, { status: 'ready', signals: [], unavailablePackages: 500 });
    // Another /56 of the same /48 shares A's quota.
    assert.deepEqual((await post('a4_', { 'x-forwarded-for': '2001:db8:1:200::1' })).history, { status: 'ready', signals: [], unavailablePackages: 500 });
    assert.equal(s.enqueued.flat().length, 1500);
    // A second client (another /48, and an IPv4 one) is unaffected and still enqueues.
    assert.deepEqual((await post('b_', { 'x-forwarded-for': '2001:db8:2::1' })).history, { status: 'pending', pendingPackages: 500 });
    assert.deepEqual((await post('c_', { 'x-forwarded-for': '5.5.5.5' })).history, { status: 'pending', pendingPackages: 500 });
    assert.equal(s.enqueued.flat().length, 2500);
    assert.deepEqual(s.enqueued.at(-1), many(500, 'c_').map((p) => p.name));
  });
});

test('R48: names the registry does not know (404) are never charged to the quota', async () => {
  const gone = many(1500, 'nf');
  await withServer({ notFound: new Set(gone.map((p) => p.name)) }, async (s) => {
    const h = { 'x-forwarded-for': '4.4.4.4' };
    const dropped = (await (await s.post({ packages: gone }, h)).json()) as Report;
    assert.equal(dropped.totals.notFound, 1500);
    assert.deepEqual(s.enqueued, []);
    // The full 1,500 is still available for names that exist.
    for (let i = 0; i < 3; i++) {
      const r = (await (await s.post({ packages: many(500, `ok${i}_`) }, h)).json()) as Report;
      assert.deepEqual(r.history, { status: 'pending', pendingPackages: 500 }, `request ${i}`);
    }
    assert.equal(s.enqueued.flat().length, 1500);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const abortable = (s: { url: string }, body: unknown, headers: Record<string, string>) => {
  const ac = new AbortController();
  const done = fetch(`${s.url}/api/report`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ac.signal,
  }).then((r) => r.status, () => 'aborted');
  return { ac, done };
};

test('history phase: a client that disconnects stops further store calls, enqueue and quota charges, and frees its slots', async () => {
  await withServer({ historyDelayMs: 150 }, async (s) => {
    const h = { 'x-forwarded-for': '3.3.3.3' };
    const items = many(600); // three batches of names
    const first = abortable(s, { packages: items }, h);
    const second = abortable(s, { packages: items }, h); // the client's second slot
    await until(() => s.historyCalls.length === 2); // both are inside their first batch
    first.ac.abort();
    second.ac.abort();
    assert.equal(await first.done, 'aborted');
    await sleep(500); // longer than every remaining batch would take
    assert.equal(s.historyCalls.length, 2, 'no further store calls after the disconnect');
    assert.deepEqual(s.enqueued, [], 'nothing enqueued for a client that left');
    // Slots are free: two new requests from the same client run (a leaked slot would give 429)...
    const live = [s.post({ packages: many(500, 'a_') }, h), s.post({ packages: many(500, 'b_') }, h)];
    for (const r of await Promise.all(live)) assert.equal(r.status, 200);
    // ...and the quota was not charged by the aborted requests: the client still has its full 1,500 names (1,000 used here).
    const third = (await (await s.post({ packages: many(500, 'c_') }, h)).json()) as Report;
    assert.deepEqual(third.history, { status: 'pending', pendingPackages: 500 });
    assert.equal(s.enqueued.flat().length, 1500);
  });
});

test('history phase: a disconnect after the first batch stops before the next batch', async () => {
  await withServer({ historyDelayMs: 100 }, async (s) => {
    const req = abortable(s, { packages: many(600) }, { 'x-forwarded-for': '3.3.3.4' });
    await until(() => s.historyCalls.length === 2); // first batch done, second in flight
    req.ac.abort();
    assert.equal(await req.done, 'aborted');
    await sleep(400);
    assert.equal(s.historyCalls.length, 2);
    assert.deepEqual(s.enqueued, []);
  });
});

test('history phase: the deadline stops the batches, reports history unavailable and enqueues nothing', async () => {
  await withServer({ historyDelayMs: 150, deadlineMs: 100 }, async (s) => {
    const res = await s.post({ packages: many(600) });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as Report).history, { status: 'unavailable' });
    await sleep(500);
    assert.equal(s.historyCalls.length, 1, 'no batch starts after the deadline');
    assert.deepEqual(s.enqueued, []);
    // The slot came back too.
    assert.equal((await s.post({ packages: many(1, 'z') })).status, 200);
  });
});

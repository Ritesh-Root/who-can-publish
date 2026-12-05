import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createBackfill } from '../src/server/backfill.ts';
import { publishRows } from '../src/core/history.ts';
import type { Store, TrendPoint } from '../src/server/store.ts';
import type { PublishRow } from '../src/core/types.ts';

const fixtureText = readFileSync(new URL('./fixtures/packument-small.json', import.meta.url), 'utf8');
const fixture: unknown = JSON.parse(fixtureText);

function fakeStore() {
  const saved = new Map<string, PublishRow[]>();
  const unavailable: string[] = [];
  const store: Store = {
    history: async () => new Map(),
    saveHistory: async (name, rows) => void saved.set(name, rows),
    markUnavailable: async (name) => void unavailable.push(name),
    trend: async (): Promise<TrendPoint[]> => [],
  };
  return { store, saved, unavailable };
}

const ok = (text: string, headers: Record<string, string> = {}) => new Response(text, { status: 200, headers });

test('enqueue fetches each distinct name once, with the User-Agent and encoded scoped URL', async () => {
  const { store } = fakeStore();
  const calls: { url: string; ua: string | null }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, ua: new Headers(init?.headers).get('user-agent') });
    return ok(fixtureText);
  }) as typeof fetch;
  const bf = createBackfill({ store, fetch: fetchFn, userAgent: 'wcp-test' });
  bf.enqueue(['a', 'a', '@s/b']);
  await bf.idle();
  assert.deepEqual(calls.map((c) => c.url).sort(), ['https://registry.npmjs.org/%40s%2fb'.replace('%40', '@'), 'https://registry.npmjs.org/a'].sort());
  assert.ok(calls.every((c) => c.ua === 'wcp-test'));
});

test('a name already queued or in flight is not queued again', async () => {
  const { store } = fakeStore();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let n = 0;
  const fetchFn = (async () => {
    n++;
    await gate;
    return ok(fixtureText);
  }) as typeof fetch;
  const bf = createBackfill({ store, fetch: fetchFn, userAgent: 'ua' });
  bf.enqueue(['a']);
  await new Promise((r) => setImmediate(r));
  assert.equal(bf.inFlight(), 1);
  bf.enqueue(['a']);
  release();
  await bf.idle();
  assert.equal(n, 1);
});

test('concurrency never exceeds 2', async () => {
  const { store } = fakeStore();
  let active = 0;
  let peak = 0;
  const fetchFn = (async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return ok(fixtureText);
  }) as typeof fetch;
  const bf = createBackfill({ store, fetch: fetchFn, userAgent: 'ua' });
  bf.enqueue(['a', 'b', 'c', 'd', 'e']);
  await bf.idle();
  assert.equal(peak, 2);
});

test('saveHistory receives publishRows(packument) for the queued name', async () => {
  const { store, saved, unavailable } = fakeStore();
  const bf = createBackfill({ store, fetch: (async () => ok(fixtureText)) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['demo-widget']);
  await bf.idle();
  assert.deepEqual(saved.get('demo-widget'), publishRows(fixture));
  assert.deepEqual(unavailable, []);
});

test('404 marks the package unavailable', async () => {
  const { store, saved, unavailable } = fakeStore();
  const bf = createBackfill({ store, fetch: (async () => new Response('nope', { status: 404 })) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['gone']);
  await bf.idle();
  assert.deepEqual(unavailable, ['gone']);
  assert.equal(saved.size, 0);
});

test('a thrown fetch error marks the package unavailable', async () => {
  const { store, unavailable } = fakeStore();
  const bf = createBackfill({ store, fetch: (async () => { throw new Error('boom'); }) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['x']);
  await bf.idle();
  assert.deepEqual(unavailable, ['x']);
});

test('invalid package names are dropped silently, without a fetch', async () => {
  const { store, unavailable } = fakeStore();
  let n = 0;
  const bf = createBackfill({ store, fetch: (async () => (n++, ok(fixtureText))) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['../etc/passwd', 'UPPER', '', 'a/b']);
  await bf.idle();
  assert.equal(n, 0);
  assert.deepEqual(unavailable, []);
});

test('content-length above maxBytes marks unavailable and cancels the body', async () => {
  const { store, saved, unavailable } = fakeStore();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const fetchFn = (async () => new Response(body, { status: 200, headers: { 'content-length': '1000' } })) as typeof fetch;
  const bf = createBackfill({ store, fetch: fetchFn, userAgent: 'ua', maxBytes: 100 });
  bf.enqueue(['big']);
  await bf.idle();
  assert.deepEqual(unavailable, ['big']);
  assert.equal(saved.size, 0);
  assert.equal(cancelled, true);
});

test('a streamed body above maxBytes with no content-length is cancelled and marked unavailable', async () => {
  const { store, saved, unavailable } = fakeStore();
  let cancelled = false;
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      sent += 60;
      c.enqueue(new Uint8Array(60));
    },
    cancel() {
      cancelled = true;
    },
  });
  const bf = createBackfill({ store, fetch: (async () => new Response(body, { status: 200 })) as typeof fetch, userAgent: 'ua', maxBytes: 100 });
  bf.enqueue(['big']);
  await bf.idle();
  assert.deepEqual(unavailable, ['big']);
  assert.equal(saved.size, 0);
  assert.equal(cancelled, true);
  assert.ok(sent <= 240, `read too far: ${sent}`);
});

test('unparseable JSON marks the package unavailable', async () => {
  const { store, unavailable } = fakeStore();
  const bf = createBackfill({ store, fetch: (async () => ok('<html>')) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['x']);
  await bf.idle();
  assert.deepEqual(unavailable, ['x']);
});

test('idle resolves immediately when nothing is queued, and never logs package names', async () => {
  const logged: unknown[][] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a: unknown[]) => void logged.push(a);
  try {
    const { store } = fakeStore();
    const bf = createBackfill({ store, fetch: (async () => new Response('', { status: 404 })) as typeof fetch, userAgent: 'ua' });
    await bf.idle();
    bf.enqueue(['secret-pkg']);
    await bf.idle();
  } finally {
    Object.assign(console, orig);
  }
  assert.doesNotMatch(JSON.stringify(logged), /secret-pkg/);
});

test('finished names are remembered: re-enqueue after idle makes no fetch (saved and 404)', async () => {
  const { store } = fakeStore();
  const urls: string[] = [];
  const fetchFn = (async (url: string) => {
    urls.push(url);
    return url.endsWith('/gone') ? new Response('', { status: 404 }) : ok(fixtureText);
  }) as typeof fetch;
  const bf = createBackfill({ store, fetch: fetchFn, userAgent: 'ua' });
  bf.enqueue(['a', 'gone']);
  await bf.idle();
  assert.equal(urls.length, 2);
  bf.enqueue(['a', 'gone']);
  await bf.idle();
  assert.equal(urls.length, 2);
});

test('rememberLimit evicts the oldest finished name first', async () => {
  const { store } = fakeStore();
  const urls: string[] = [];
  const fetchFn = (async (url: string) => (urls.push(url), ok(fixtureText))) as typeof fetch;
  const bf = createBackfill({ store, fetch: fetchFn, userAgent: 'ua', rememberLimit: 2 });
  for (const n of ['a', 'b', 'c']) {
    bf.enqueue([n]);
    await bf.idle();
  }
  assert.equal(urls.length, 3);
  bf.enqueue(['b', 'c']);
  await bf.idle();
  assert.equal(urls.length, 3);
  bf.enqueue(['a']);
  await bf.idle();
  assert.equal(urls.length, 4);
  assert.ok(urls[3]!.endsWith('/a'));
});

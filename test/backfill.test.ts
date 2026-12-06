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
  const calls: string[] = [];
  const store: Store = {
    history: async () => (calls.push('history'), new Map()),
    saveHistory: async (name, rows) => void (calls.push('save'), saved.set(name, rows)),
    markUnavailable: async (name) => void (calls.push('unavailable'), unavailable.push(name)),
    trend: async (): Promise<TrendPoint[]> => (calls.push('trend'), []),
    unavailable: async () => new Set<string>(),
  };
  return { store, saved, unavailable, calls };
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

test('404 never touches the store: nothing about a 404d name is persisted', async () => {
  const { store, calls } = fakeStore();
  const bf = createBackfill({ store, fetch: (async () => new Response('nope', { status: 404 })) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['gone']);
  await bf.idle();
  assert.deepEqual(calls, []);
});

for (const status of [429, 500, 503]) {
  test(`HTTP ${status} is transient: no store call, and a re-enqueue refetches at once`, async () => {
    const { store, calls } = fakeStore();
    let n = 0;
    const bf = createBackfill({ store, fetch: (async () => (n++, new Response('', { status }))) as typeof fetch, userAgent: 'ua' });
    bf.enqueue(['x']);
    await bf.idle();
    bf.enqueue(['x']);
    await bf.idle();
    assert.equal(n, 2);
    assert.deepEqual(calls, []);
  });
}

test('a thrown fetch error is transient: no store call, retried on re-enqueue', async () => {
  const { store, calls } = fakeStore();
  let n = 0;
  const bf = createBackfill({ store, fetch: (async () => { n++; throw new Error('boom'); }) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['x']);
  await bf.idle();
  bf.enqueue(['x']);
  await bf.idle();
  assert.equal(n, 2);
  assert.deepEqual(calls, []);
});

test('a saveHistory throw is transient: no markUnavailable, retried on re-enqueue', async () => {
  const { store, calls } = fakeStore();
  store.saveHistory = async () => { calls.push('save'); throw new Error('db down'); };
  let n = 0;
  const bf = createBackfill({ store, fetch: (async () => (n++, ok(fixtureText))) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['demo-widget']);
  await bf.idle();
  bf.enqueue(['demo-widget']);
  await bf.idle();
  assert.equal(n, 2);
  assert.deepEqual(calls, ['save', 'save']);
});

test('the fetch refuses redirects', async () => {
  const { store } = fakeStore();
  let redirect: string | undefined;
  const bf = createBackfill({ store, fetch: (async (_u: string, init?: RequestInit) => ((redirect = init?.redirect), ok(fixtureText))) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['a']);
  await bf.idle();
  assert.equal(redirect, 'error');
});

test('names over the 10,000 queue cap are dropped silently', async () => {
  const { store } = fakeStore();
  let n = 0;
  const bf = createBackfill({ store, fetch: (async () => (n++, new Response('', { status: 404 }))) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(Array.from({ length: 10_001 }, (_, i) => `p${i}`));
  await bf.idle();
  assert.equal(n, 10_000);
});

test('finished names are re-fetched only after refetchAfterMs', async () => {
  const { store } = fakeStore();
  let t = 1_000_000;
  let n = 0;
  const bf = createBackfill({ store, fetch: (async () => (n++, ok(fixtureText))) as typeof fetch, userAgent: 'ua', now: () => t });
  bf.enqueue(['a']);
  await bf.idle();
  assert.equal(n, 1);
  t += 9 * 60_000;
  bf.enqueue(['a']);
  await bf.idle();
  assert.equal(n, 1);
  t += 2 * 60_000;
  bf.enqueue(['a']);
  await bf.idle();
  assert.equal(n, 2);
});

test('invalid package names are dropped silently, without a fetch', async () => {
  const { store, unavailable } = fakeStore();
  let n = 0;
  const bf = createBackfill({ store, fetch: (async () => (n++, ok(fixtureText))) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['../etc/passwd', '.hidden', '', 'a/b']);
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

test('unparseable JSON is transient: no store call', async () => {
  const { store, calls } = fakeStore();
  const bf = createBackfill({ store, fetch: (async () => ok('<html>')) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['x']);
  await bf.idle();
  assert.deepEqual(calls, []);
});

test('a multi-byte character split across chunks still parses', async () => {
  const { store, saved } = fakeStore();
  const bytes = new TextEncoder().encode(JSON.stringify({ name: 'demo', versions: { '1.0.0': { _npmUser: { name: 'é-fake' } } }, time: { '1.0.0': '2024-01-01T00:00:00Z' } }));
  const cut = bytes.indexOf(0xc3) + 1;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes.slice(0, cut));
      c.enqueue(bytes.slice(cut));
      c.close();
    },
  });
  const bf = createBackfill({ store, fetch: (async () => new Response(body, { status: 200 })) as typeof fetch, userAgent: 'ua' });
  bf.enqueue(['demo']);
  await bf.idle();
  assert.equal(saved.get('demo')?.[0]?.publisher, 'é-fake');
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

test('an over-limit name is remembered as finished: re-enqueue within the window makes no fetch', async () => {
  const { store, unavailable } = fakeStore();
  let n = 0;
  const bf = createBackfill({ store, fetch: (async () => (n++, new Response('x', { status: 200, headers: { 'content-length': '1000' } }))) as typeof fetch, userAgent: 'ua', maxBytes: 100 });
  bf.enqueue(['big']);
  await bf.idle();
  bf.enqueue(['big']);
  await bf.idle();
  assert.equal(n, 1);
  assert.deepEqual(unavailable, ['big']);
});

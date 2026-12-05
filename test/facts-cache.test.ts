import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedFacts } from '../src/server/facts-cache.ts';
import type { Facts } from '../src/core/facts.ts';
import type { VersionFacts } from '../src/core/types.ts';

const vf = (name: string, version: string): VersionFacts => ({ name, version, publisher: 'a', trusted: false, provenance: false, installScript: false });
const HOUR = 3_600_000;

function counting(over: Partial<Facts> = {}) {
  const calls = { version: 0, collaborators: 0 };
  const inner: Facts = {
    version: async (n, v) => (calls.version++, vf(n, v)),
    collaborators: async () => (calls.collaborators++, ['alice']),
    ...over,
  };
  return { inner, calls };
}

test('version facts are cached with no expiry', async () => {
  let t = 0;
  const { inner, calls } = counting();
  const f = cachedFacts(inner, { now: () => t });
  await f.version('p', '1.0.0');
  t += 1000 * HOUR;
  assert.deepEqual(await f.version('p', '1.0.0'), vf('p', '1.0.0'));
  assert.equal(calls.version, 1);
  await f.version('p', '1.0.1');
  assert.equal(calls.version, 2);
});

test('collaborators are cached for 24 hours', async () => {
  let t = 0;
  const { inner, calls } = counting();
  const f = cachedFacts(inner, { now: () => t });
  await f.collaborators('p');
  t += 24 * HOUR - 1;
  await f.collaborators('p');
  assert.equal(calls.collaborators, 1);
  t += 1;
  await f.collaborators('p');
  assert.equal(calls.collaborators, 2);
});

test('not-found is cached for 1 hour, for both kinds', async () => {
  let t = 0;
  let n = 0;
  const f = cachedFacts(
    { version: async () => (n++, 'not-found'), collaborators: async () => (n++, 'not-found') },
    { now: () => t },
  );
  assert.equal(await f.version('p', '1.0.0'), 'not-found');
  assert.equal(await f.collaborators('p'), 'not-found');
  t += HOUR - 1;
  await f.version('p', '1.0.0');
  await f.collaborators('p');
  assert.equal(n, 2);
  t += 1;
  await f.version('p', '1.0.0');
  await f.collaborators('p');
  assert.equal(n, 4);
});

test("'failed' is never cached", async () => {
  let n = 0;
  const f = cachedFacts({ version: async () => (n++, 'failed'), collaborators: async () => (n++, 'failed') });
  await f.version('p', '1.0.0');
  await f.version('p', '1.0.0');
  await f.collaborators('p');
  await f.collaborators('p');
  assert.equal(n, 4);
});

test('oldest entries are evicted past maxEntries', async () => {
  const { inner, calls } = counting();
  const f = cachedFacts(inner, { maxEntries: 2 });
  await f.version('a', '1.0.0');
  await f.version('b', '1.0.0');
  await f.version('c', '1.0.0'); // evicts a
  assert.equal(calls.version, 3);
  await f.version('b', '1.0.0');
  await f.version('c', '1.0.0');
  assert.equal(calls.version, 3);
  await f.version('a', '1.0.0');
  assert.equal(calls.version, 4);
});

test('at most `concurrency` inner calls are in flight across all callers', async () => {
  let active = 0;
  let peak = 0;
  const releases: (() => void)[] = [];
  const inner: Facts = {
    version: async (n, v) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => releases.push(r));
      active--;
      return vf(n, v);
    },
    collaborators: async () => ['x'],
  };
  const f = cachedFacts(inner, { concurrency: 3 });
  const all = Promise.all(Array.from({ length: 10 }, (_, i) => f.version(`p${i}`, '1.0.0')));
  for (let spins = 0; spins < 50 && releases.length < 10; spins++) {
    await new Promise((r) => setImmediate(r));
    assert.ok(active <= 3);
    releases.splice(0).forEach((r) => r());
  }
  await all;
  assert.equal(peak, 3);
});

test('a slot is released when the inner call throws', async () => {
  let n = 0;
  const f = cachedFacts(
    { version: async () => { n++; throw new Error('x'); }, collaborators: async () => [] },
    { concurrency: 1 },
  );
  await assert.rejects(f.version('a', '1.0.0'));
  await assert.rejects(f.version('b', '1.0.0'));
  assert.equal(n, 2);
});

test('R36b: peek() returns the fresh cached version result (fact or not-found) without an inner call', async () => {
  let calls = 0;
  const f = cachedFacts({
    version: async (n, v) => (calls++, n === 'gone' ? 'not-found' : n === 'bad' ? 'failed' : vf(n, v)),
    collaborators: async () => ['x'],
  });
  assert.equal(f.peek('p', '1.0.0'), undefined);
  await f.version('p', '1.0.0');
  await f.version('gone', '1.0.0');
  await f.version('bad', '1.0.0');
  await f.collaborators('q');
  const before = calls;
  assert.deepEqual(f.peek('p', '1.0.0'), vf('p', '1.0.0'));
  assert.equal(f.peek('p', '1.0.1'), undefined);
  assert.equal(f.peek('gone', '1.0.0'), 'not-found');
  assert.equal(f.peek('bad', '1.0.0'), undefined);
  assert.equal(f.peek('q', '1.0.0'), undefined);
  assert.equal(calls, before);
});

test('R36b: a peeked value stays valid after the cache evicts it, and peek does not use the in-flight limiter', async () => {
  let calls = 0;
  const f = cachedFacts({ version: async (n, v) => (calls++, vf(n, v)), collaborators: async () => ['x'] }, { maxEntries: 1, concurrency: 1 });
  await f.version('a', '1.0.0');
  const held = f.peek('a', '1.0.0');
  await f.version('b', '1.0.0'); // evicts a
  assert.deepEqual(held, vf('a', '1.0.0'));
  assert.equal(f.peek('a', '1.0.0'), undefined);
  assert.equal(calls, 2);
});

test('R28d: not-found entries live in their own bounded cache and never evict facts', async () => {
  let n = 0;
  const f = cachedFacts(
    { version: async (name, v) => (name.startsWith('gone') ? (n++, 'not-found') : (n++, vf(name, v))), collaborators: async () => (n++, 'not-found') },
    { maxEntries: 2, maxNotFound: 3 },
  );
  await f.version('a', '1.0.0');
  await f.version('b', '1.0.0');
  for (let i = 0; i < 10; i++) await f.version(`gone${i}`, '1.0.0');
  await f.collaborators('c0');
  assert.equal(n, 13);
  await f.version('a', '1.0.0');
  await f.version('b', '1.0.0');
  assert.equal(n, 13, 'real facts survived the junk');
  // Only the newest 3 not-found entries are kept: gone9, gone8 and c0 here.
  await f.version('gone9', '1.0.0');
  await f.collaborators('c0');
  assert.equal(n, 13);
  await f.version('gone0', '1.0.0');
  assert.equal(n, 14);
});

test('R28e: concurrent identical lookups share one inner call; a failure is not remembered', async () => {
  let calls = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let fail = true;
  const f = cachedFacts({
    version: async (name, v) => {
      calls++;
      await gate;
      if (fail) throw new Error('x');
      return vf(name, v);
    },
    collaborators: async () => (calls++, await gate, ['x']),
  });
  const first = [f.version('p', '1.0.0'), f.version('p', '1.0.0'), f.version('p', '1.0.0')].map((p) => p.then(() => 'ok', () => 'rejected'));
  const other = f.version('q', '1.0.0').then(() => 'ok', () => 'rejected');
  const collabs = [f.collaborators('p'), f.collaborators('p')];
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 3, 'one per distinct key: p version, q version, p collaborators');
  open();
  assert.deepEqual(await Promise.all(first), ['rejected', 'rejected', 'rejected']);
  assert.equal(await other, 'rejected');
  assert.deepEqual(await Promise.all(collabs), [['x'], ['x']]);
  fail = false;
  assert.deepEqual(await f.version('p', '1.0.0'), vf('p', '1.0.0'));
  assert.equal(calls, 4);
});

test('peek() stops returning a cached not-found once it expires', async () => {
  let t = 0;
  const f = cachedFacts({ version: async () => 'not-found', collaborators: async () => 'not-found' }, { now: () => t });
  await f.version('gone', '1.0.0');
  t += HOUR - 1;
  assert.equal(f.peek('gone', '1.0.0'), 'not-found');
  t += 1;
  assert.equal(f.peek('gone', '1.0.0'), undefined);
});

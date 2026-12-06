import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { createPgStore } from '../src/server/store.ts';
import type { PublishRow } from '../src/core/types.ts';
import { readFileSync } from 'node:fs';

const URL_OK = 'postgres://user:pw@secret-host.invalid:5432/db?sslmode=require';

type FakeClient = EventEmitter & { query: (sql: string) => Promise<unknown>; release: (err?: Error | boolean) => void };

function fake(failOn?: string) {
  const releases: unknown[][] = [];
  const errorListenersDuringQuery: number[] = [];
  const client = new EventEmitter() as FakeClient;
  client.query = async (sql: string) => {
    errorListenersDuringQuery.push(client.listenerCount('error'));
    if (failOn && sql.includes(failOn)) throw new Error('boom');
    return { rows: [] };
  };
  client.release = (...a: unknown[]) => void releases.push(a);
  const pool = Object.assign(new EventEmitter(), {
    connect: async () => client,
    query: async () => ({ rows: [] }),
    end: async () => {},
  });
  let cfg: pg.PoolConfig | undefined;
  const make = (c: pg.PoolConfig) => ((cfg = c), pool as unknown as pg.Pool);
  return { pool, client, releases, errorListenersDuringQuery, make, cfg: () => cfg };
}

const row: PublishRow = { name: 'p', version: '1.0.0', publishedAt: '2024-01-01T00:00:00.000Z', publisher: 'a', trusted: false, provenance: false, installScript: false };

test('pool config: max 5, verified TLS, connect and query timeouts', () => {
  const f = fake();
  createPgStore(URL_OK, f.make);
  assert.equal(f.cfg()?.max, 5);
  assert.equal(f.cfg()?.connectionTimeoutMillis, 5000);
  assert.equal(f.cfg()?.query_timeout, 10000);
  assert.deepEqual(f.cfg()?.ssl, { rejectUnauthorized: true });
});

test('an error event on the pool does not throw', () => {
  const f = fake();
  createPgStore(URL_OK, f.make);
  assert.doesNotThrow(() => f.pool.emit('error', new Error('idle client died')));
});

test('saveHistory: client errors are swallowed while checked out, and a failure releases the client with the error', async () => {
  const f = fake('INSERT INTO publishes');
  const store = createPgStore(URL_OK, f.make);
  await assert.rejects(store.saveHistory('p', [row]), /boom/);
  assert.ok(f.errorListenersDuringQuery.every((n) => n > 0));
  assert.equal(f.releases.length, 1);
  assert.ok(f.releases[0]![0] instanceof Error);
  assert.equal(f.client.listenerCount('error'), 0);
});

test('saveHistory: success releases the client without an error argument', async () => {
  const f = fake();
  const store = createPgStore(URL_OK, f.make);
  await store.saveHistory('p', [row]);
  assert.deepEqual(f.releases, [[]]);
});

for (const [qs, bad] of [
  ['sslmode=no-verify', true],
  ['sslmode=disable', true],
  ['sslmode=prefer', true],
  ['sslmode=require&uselibpqcompat=true', true],
  ['sslmode=require&ssl=false', true],
  ['sslmode=require&sslnegotiation=direct', true],
  ['uselibpqcompat=true', true],
  ['sslmode=require', false],
  ['sslmode=verify-full', false],
  ['', false],
] as const) {
  test(`TLS parameters "${qs}" ${bad ? 'are rejected' : 'are accepted'}`, () => {
    const f = fake();
    const url = `postgres://user:pw@secret-host.invalid:5432/db${qs ? `?${qs}` : ''}`;
    if (!bad) return void assert.doesNotThrow(() => createPgStore(url, f.make));
    assert.throws(
      () => createPgStore(url, f.make),
      (e: Error) => e.message === 'DATABASE_URL has unsupported TLS parameters' && !e.message.includes('secret-host'),
    );
    assert.equal(f.cfg(), undefined, 'no pool created');
  });
}

test('an unparseable URL is rejected without echoing it', () => {
  const f = fake();
  assert.throws(
    () => createPgStore('not a url secret-token', f.make),
    (e: Error) => !e.message.includes('secret-token'),
  );
});

test('unavailable: queries only flagged names and returns them as a set', async () => {
  const f = fake();
  const seen: { sql: string; params: unknown[] | undefined }[] = [];
  (f.pool as unknown as { query: unknown }).query = async (sql: string, params?: unknown[]) => {
    seen.push({ sql, params });
    return { rows: [{ name: 'b' }, { name: '@s/c' }] };
  };
  const store = createPgStore(URL_OK, f.make);
  const out = await store.unavailable(['a', 'b', '@s/c']);
  assert.deepEqual([...out].sort(), ['@s/c', 'b']);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.sql, /name = ANY\(\$1::text\[\]\) AND unavailable AND unavailable_at > now\(\) - interval '24 hours'/);
  assert.deepEqual(seen[0]!.params, [['a', 'b', '@s/c']]);
});

test('unavailable: no names means no query', async () => {
  const f = fake();
  (f.pool as unknown as { query: unknown }).query = async () => assert.fail('must not query');
  const store = createPgStore(URL_OK, f.make);
  assert.equal((await store.unavailable([])).size, 0);
});

test('markUnavailable stamps unavailable_at', async () => {
  const f = fake();
  const seen: string[] = [];
  (f.pool as unknown as { query: unknown }).query = async (sql: string) => (seen.push(sql), { rows: [] });
  await createPgStore(URL_OK, f.make).markUnavailable('p');
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /unavailable_at = now\(\)/);
  assert.match(seen[0]!, /INSERT INTO packages \(name, unavailable, unavailable_at\) VALUES \(\$1, true, now\(\)\)/);
});

test('schema.sql adds unavailable_at to tables built from the older schema', () => {
  const sql = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.match(sql, /ALTER TABLE packages ADD COLUMN IF NOT EXISTS unavailable_at timestamptz;/);
  assert.ok(sql.indexOf('CREATE TABLE IF NOT EXISTS packages') < sql.indexOf('ALTER TABLE packages'));
});

test('refreshTrend: CALLs the aggregate refresh through the pool with a 15 minute timeout, outside a transaction', async () => {
  const f = fake();
  const seen: { text?: string; query_timeout?: number }[] = [];
  (f.pool as unknown as { query: unknown }).query = async (q: { text: string; query_timeout: number }) => (seen.push(q), { rows: [] });
  const store = createPgStore(URL_OK, f.make);
  await store.refreshTrend();
  assert.deepEqual(seen, [{ text: "CALL refresh_continuous_aggregate('trusted_weekly', NULL, NULL)", query_timeout: 15 * 60_000 }]);
  assert.equal(f.releases.length, 0);
  assert.equal(f.cfg()?.query_timeout, 10000); // request queries keep their 10 s limit
});

test("R44: the publishes hypertable uses 1-year chunks and the create stays re-runnable", () => {
  const sql = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.match(sql, /create_hypertable\('publishes', by_range\('published_at', INTERVAL '1 year'\), if_not_exists => true\)/);
});

test('R49: schema indexes publishes by (name, published_at) for the history facts, and stays re-runnable', () => {
  const sql = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE INDEX IF NOT EXISTS publishes_name_time ON publishes \(name, published_at\);/);
});

test('C-M2: countSaved is one count query on packages with history, and returns a number', async () => {
  const f = fake();
  const seen: { text: string; values: unknown[] }[] = [];
  (f.pool as unknown as { query: unknown }).query = async (text: string, values: unknown[]) => (seen.push({ text, values }), { rows: [{ count: '7' }] });
  const n = await createPgStore(URL_OK, f.make).countSaved(['a', 'b']);
  assert.equal(n, 7);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.text, /SELECT count\(\*\) FROM packages WHERE name = ANY\(\$1(::text\[\])?\) AND history_at IS NOT NULL/);
  assert.deepEqual(seen[0]!.values, [['a', 'b']]);
  assert.equal(await createPgStore(URL_OK, f.make).countSaved([]), 0);
  assert.equal(seen.length, 1, 'no query for an empty list');
});

test('R49: historyFacts is one parameterized query over two parallel arrays, and maps the columns', async () => {
  const f = fake();
  const seen: { text: string; values: unknown[] }[] = [];
  const record = { name: 'a', version: '1.1.0', found: true, publisher: null, trusted: false, has_earlier: true, trusted_before: true, publisher_seen_before: false };
  (f.pool as unknown as { query: unknown }).query = async (text: string, values: unknown[]) => (seen.push({ text, values }), { rows: [record] });
  const store = createPgStore(URL_OK, f.make);
  const out = await store.historyFacts([{ name: 'a', version: '1.1.0' }, { name: "b'; DROP TABLE x;--", version: '2.0.0' }]);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.text, /unnest\(\$1::text\[\], \$2::text\[\]\)/);
  assert.match(seen[0]!.text, /LEFT JOIN LATERAL/);
  assert.match(seen[0]!.text, /history_at IS NOT NULL/);
  assert.doesNotMatch(seen[0]!.text, /DROP TABLE/);
  assert.deepEqual(seen[0]!.values, [['a', "b'; DROP TABLE x;--"], ['1.1.0', '2.0.0']]);
  assert.deepEqual(out, [{ name: 'a', version: '1.1.0', found: true, publisher: null, trusted: false, hasEarlier: true, trustedBefore: true, publisherSeenBefore: false }]);
  assert.deepEqual(await store.historyFacts([]), []);
  assert.equal(seen.length, 1, 'no query for an empty list');
});

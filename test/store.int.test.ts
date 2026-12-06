import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { pgStore } from '../src/server/store.ts';
import { historySignalsMany, signalsFromFacts } from '../src/core/history.ts';
import type { PublishRow } from '../src/core/types.ts';

const url = process.env.DATABASE_URL_TEST;

// schema.sql has no semicolons inside literals, so splitting on statement ends is safe.
function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((x) => x.trim())
    .filter(Boolean);
}

// Runs only against a scratch Timescale database named by DATABASE_URL_TEST.
test('store round-trips history, computes history facts in SQL and serves the weekly trend', { skip: !url }, async () => {
  const schema = `wcp_${process.pid}_${Date.now()}`;
  const admin = new pg.Pool({ connectionString: url!, max: 1, ssl: { rejectUnauthorized: true } });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    // One statement per query() call: never send multi-statement strings.
    await admin.query(`SET search_path TO ${schema}, public`);
    for (const stmt of statements(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'))) await admin.query(stmt);
    // pgStore pools use their own connections, so point them at the scratch schema via libpq options.
    const u = new URL(url!);
    u.searchParams.set('options', `-c search_path=${schema},public`);
    const scoped = pgStore(u.toString());
    const row = (version: string, publishedAt: string, trusted: boolean): PublishRow => ({
      name: 'demo', version, publishedAt, publisher: 'alice-fake', trusted, provenance: false, installScript: false,
    });
    const rows = [row('1.0.0', '2024-01-01T00:00:00.000Z', true), row('1.1.0', '2024-01-02T00:00:00.000Z', false)];
    assert.deepEqual(await scoped.historyFacts([{ name: 'demo', version: '1.1.0' }]), [], 'no packages row: no fact');
    await scoped.saveHistory('demo', rows);
    await scoped.saveHistory('demo', rows);
    const stored = await admin.query('SELECT version, publisher, trusted, published_at FROM publishes WHERE name = $1 ORDER BY published_at', ['demo']);
    assert.deepEqual(
      stored.rows.map((r) => ({ version: r.version, publishedAt: (r.published_at as Date).toISOString(), publisher: r.publisher, trusted: r.trusted })),
      rows.map((r) => ({ version: r.version, publishedAt: r.publishedAt, publisher: r.publisher, trusted: r.trusted })),
    );
    assert.deepEqual(
      await scoped.historyFacts([{ name: 'demo', version: '1.1.0' }, { name: 'demo', version: '1.1.0' }, { name: 'other', version: '1.0.0' }]),
      [{ name: 'demo', version: '1.1.0', found: true, publisher: 'alice-fake', trusted: false, hasEarlier: true, trustedBefore: true, publisherSeenBefore: true }],
      'one fact per distinct pair, only for names with history',
    );

    // Both signals, tied timestamps, a duplicated version, null publishers, a missing version and a name with no rows.
    const sig = (version: string, publishedAt: string, publisher: string | null, trusted: boolean): PublishRow => ({
      name: 'sig', version, publishedAt, publisher, trusted, provenance: false, installScript: false,
    });
    const sigRows = [
      sig('1.0.0', '2024-03-01T00:00:00.000Z', 'alice-fake', true),
      sig('1.1.0', '2024-03-02T00:00:00.000Z', 'mallory-fake', false), // downgrade and a new publisher
      sig('1.1.1', '2024-03-02T00:00:00.000Z', null, false), // tied with 1.1.0, null publisher
      sig('1.2.0', '2024-03-03T00:00:00.000Z', 'mallory-fake', false), // known publisher, still a downgrade
      sig('1.2.0', '2024-03-04T00:00:00.000Z', 'bob-fake', true), // duplicate version: the first row counts
      sig('1.3.0', '2024-03-05T00:00:00.000Z', 'GitHub Actions', true), // trusted newcomer: no signal
    ];
    await scoped.saveHistory('sig', sigRows);
    await scoped.saveHistory('bare', []);
    const locked = [...new Set(sigRows.map((r) => r.version))].map((version) => ({ name: 'sig', version })).concat( { name: 'sig', version: '9.9.9' }, { name: 'bare', version: '1.0.0' }, { name: 'nope', version: '1.0.0' });
    const facts = await scoped.historyFacts(locked);
    assert.equal(facts.length, 7, 'five distinct sig versions, the missing one, and bare; nope has no history');
    const at = (version: string) => facts.find((f) => f.name === 'sig' && f.version === version)!;
    assert.deepEqual([at('1.0.0').hasEarlier, at('1.1.0').trustedBefore, at('1.1.0').publisherSeenBefore], [false, true, false]);
    assert.deepEqual([at('1.1.1').hasEarlier, at('1.1.1').publisher], [true, null], 'tie: version breaks it');
    assert.deepEqual([at('1.2.0').publisher, at('1.2.0').trusted, at('1.2.0').publisherSeenBefore], ['mallory-fake', false, true], 'first occurrence of a duplicated version');
    assert.equal(at('9.9.9').found, false);
    assert.deepEqual(facts.find((f) => f.name === 'bare'), { name: 'bare', version: '1.0.0', found: false, publisher: null, trusted: false, hasEarlier: false, trustedBefore: false, publisherSeenBefore: false });
    assert.equal(facts.some((f) => f.name === 'nope'), false);
    const signals = signalsFromFacts(locked, facts);
    assert.deepEqual(signals, historySignalsMany(locked, sigRows), 'SQL facts give the same signals as the row walk');
    assert.deepEqual(signals.flat().map((s) => `${s.version}:${s.kind}`).sort(), ['1.1.0:first-time-publisher', '1.1.0:trust-downgrade', '1.1.1:trust-downgrade', '1.2.0:trust-downgrade']);
    await scoped.markUnavailable('other');
    assert.deepEqual(await scoped.historyFacts([{ name: 'other', version: '1.0.0' }]), []);
    assert.deepEqual([...(await scoped.unavailable(['demo', 'other']))], ['other']);
    await admin.query("UPDATE packages SET unavailable_at = now() - interval '25 hours' WHERE name = 'other'");
    assert.equal((await scoped.unavailable(['other'])).size, 0, 'flag older than 24 h is ignored');
    await admin.query(`CALL refresh_continuous_aggregate('trusted_weekly', NULL, NULL)`);
    const trend = await scoped.trend();
    assert.equal(trend.length, 3, 'demo is one week; sig spans two more');
    assert.deepEqual([trend[0]!.total, trend[0]!.trusted], [2, 1]);
    assert.equal(typeof trend[0]!.week, 'string');
    await scoped.close();
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});

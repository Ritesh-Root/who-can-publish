import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { pgStore } from '../src/server/store.ts';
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
test('store round-trips history and serves the weekly trend', { skip: !url }, async () => {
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
    assert.equal((await scoped.history(['demo'])).size, 0);
    await scoped.saveHistory('demo', rows);
    await scoped.saveHistory('demo', rows);
    assert.deepEqual((await scoped.history(['demo', 'other'])).get('demo'), rows);
    await scoped.markUnavailable('other');
    assert.equal((await scoped.history(['other'])).size, 0);
    assert.deepEqual([...(await scoped.unavailable(['demo', 'other']))], ['other']);
    await admin.query("UPDATE packages SET unavailable_at = now() - interval '25 hours' WHERE name = 'other'");
    assert.equal((await scoped.unavailable(['other'])).size, 0, 'flag older than 24 h is ignored');
    await admin.query(`CALL refresh_continuous_aggregate('trusted_weekly', NULL, NULL)`);
    const trend = await scoped.trend();
    assert.equal(trend.length, 1);
    assert.deepEqual([trend[0]!.total, trend[0]!.trusted], [2, 1]);
    assert.equal(typeof trend[0]!.week, 'string');
    await scoped.close();
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end();
  }
});

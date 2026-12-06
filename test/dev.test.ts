import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historySignalsMany, signalsFromFacts } from '../src/core/history.ts';
import { memoryStore, weekOf } from '../scripts/dev.ts';

const row = (name: string, version: string, publishedAt: string, trusted: boolean) => ({
  name, version, publishedAt, publisher: 'a', trusted, provenance: false, installScript: false,
});

test('weekOf returns the Monday of the week in UTC', () => {
  assert.equal(weekOf('2026-12-06T23:00:00.000Z'), '2026-11-30T00:00:00.000Z'); // Sunday
  assert.equal(weekOf('2026-11-30T00:00:00.000Z'), '2026-11-30T00:00:00.000Z'); // Monday
});

test('memoryStore trend counts weekly totals and trusted publishes in order', async () => {
  const store = memoryStore();
  await store.saveHistory('b', [row('b', '1.0.0', '2026-12-02T10:00:00.000Z', true)]);
  await store.saveHistory('a', [row('a', '1.0.0', '2026-11-24T10:00:00.000Z', false), row('a', '1.1.0', '2026-12-01T10:00:00.000Z', false)]);
  assert.deepEqual(await store.trend(), [
    { week: '2026-11-23T00:00:00.000Z', total: 1, trusted: 0 },
    { week: '2026-11-30T00:00:00.000Z', total: 2, trusted: 1 },
  ]);
  await store.markUnavailable('c');
  assert.deepEqual([...(await store.unavailable(['a', 'c']))], ['c']);
});

test('R49: memoryStore historyFacts follows the SQL rules: only names with history, one fact per distinct pair', async () => {
  const store = memoryStore();
  const a = [
    { ...row('a', '1.0.0', '2026-01-01T00:00:00.000Z', true), publisher: 'x' },
    { ...row('a', '1.1.0', '2026-01-02T00:00:00.000Z', false), publisher: 'y' },
    { ...row('a', '1.1.0', '2026-01-03T00:00:00.000Z', true), publisher: 'z' },
  ];
  await store.saveHistory('a', a);
  await store.saveHistory('empty', []);
  const pairs = [
    { name: 'a', version: '1.1.0' }, { name: 'a', version: '1.1.0' }, { name: 'a', version: '1.0.0' }, { name: 'a', version: '9.9.9' },
    { name: 'empty', version: '1.0.0' }, { name: 'z', version: '1.0.0' },
  ];
  const facts = await store.historyFacts(pairs);
  assert.deepEqual(facts.map((f) => [f.name, f.version, f.found]), [['a', '1.1.0', true], ['a', '1.0.0', true], ['a', '9.9.9', false], ['empty', '1.0.0', false]]);
  assert.deepEqual(signalsFromFacts(pairs, facts), historySignalsMany(pairs, a));
  assert.deepEqual(signalsFromFacts(pairs, facts)[0]!.map((s) => s.kind), ['trust-downgrade', 'first-time-publisher']);
});

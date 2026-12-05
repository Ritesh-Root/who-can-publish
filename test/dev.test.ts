import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  assert.deepEqual([...(await store.history(['a', 'z'])).keys()], ['a']);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { publishRows, historySignals, historySignalsMany, signalsFromFacts } from '../src/core/history.ts';
import { factsFromRows } from './facts-helper.ts';
import type { PublishRow } from '../src/core/types.ts';

const packument: unknown = JSON.parse(
  readFileSync(new URL('./fixtures/packument-small.json', import.meta.url), 'utf8'),
);

function row(version: string, publishedAt: string, publisher: string | null, trusted: boolean, name = 'p'): PublishRow {
  return { name, version, publishedAt, publisher, trusted, provenance: false, installScript: false };
}

test('publishRows maps the fixture, skips versions without time, and never leaks emails', () => {
  const rows = publishRows(packument);
  assert.deepEqual(
    rows.map((r) => [r.version, r.publisher, r.trusted, r.provenance, r.installScript]),
    [
      ['1.0.0', 'alice-fake', true, true, false],
      ['1.1.0', 'alice-fake', true, true, true],
      ['1.2.0', 'mallory-fake', false, false, false],
      ['1.3.0', 'alice-fake', false, false, false],
    ],
  );
  assert.ok(rows.every((r) => r.name === 'demo-widget'));
  const out = JSON.stringify(rows);
  assert.doesNotMatch(out, /email/i);
  assert.doesNotMatch(out, /example\.test/);
});

test('publishRows normalises dates and skips unparseable ones', () => {
  const rows = publishRows({
    name: 'p',
    time: { '1.0.0': '2024-01-01T02:00:00+02:00', '1.1.0': 'not a date', created: '2020-01-01T00:00:00Z' },
    versions: { '1.0.0': { _npmUser: { name: 'a' } }, '1.1.0': { _npmUser: { name: 'a' } } },
  });
  assert.deepEqual(rows.map((r) => [r.version, r.publishedAt]), [['1.0.0', '2024-01-01T00:00:00.000Z']]);
});

test('publishRows never throws on odd input', () => {
  const odd: unknown[] = [
    null, undefined, 42, 'x', [], {}, { name: 'p' }, { name: 'p', versions: [] }, { name: 'p', versions: null, time: {} },
    { name: 'p', versions: { '1.0.0': null }, time: { '1.0.0': '2024-01-01T00:00:00Z' } },
    { name: 'p', versions: { '1.0.0': [] }, time: { '1.0.0': '2024-01-01T00:00:00Z' } },
    { name: 'p', versions: { '1.0.0': {} }, time: [] },
    { name: 'p', versions: { '1.0.0': {} }, time: { '1.0.0': 5 } },
    { name: 7, versions: { '1.0.0': {} }, time: { '1.0.0': '2024-01-01T00:00:00Z' } },
  ];
  for (const input of odd) assert.deepEqual(publishRows(input), [], JSON.stringify(input));
});

test('publishRows tolerates malformed fields on a good version', () => {
  const rows = publishRows({
    name: 'p',
    time: { '1.0.0': '2024-01-01T00:00:00Z' },
    versions: { '1.0.0': { _npmUser: 'bob', dist: 'x', scripts: [] } },
  });
  assert.deepEqual(rows, [
    { name: 'p', version: '1.0.0', publishedAt: '2024-01-01T00:00:00.000Z', publisher: null, trusted: false, provenance: false, installScript: false },
  ]);
});

test('publishRows detects each install script kind', () => {
  for (const key of ['preinstall', 'install', 'postinstall']) {
    const rows = publishRows({
      name: 'p',
      time: { '1.0.0': '2024-01-01T00:00:00Z' },
      versions: { '1.0.0': { _npmUser: { name: 'a' }, scripts: { [key]: 'x' } } },
    });
    assert.equal(rows[0]?.installScript, true, key);
  }
});

test('historySignals flags a token publish after trusted ones as a trust downgrade', () => {
  const rows = publishRows(packument);
  assert.deepEqual(historySignals({ name: 'demo-widget', version: '1.3.0' }, rows), [
    { kind: 'trust-downgrade', name: 'demo-widget', version: '1.3.0', publisher: 'alice-fake' },
  ]);
});

test('historySignals flags a new publisher account as first-time-publisher', () => {
  const rows = publishRows(packument);
  const signals = historySignals({ name: 'demo-widget', version: '1.2.0' }, rows);
  assert.ok(signals.some((s) => s.kind === 'first-time-publisher' && s.publisher === 'mallory-fake'));
  assert.ok(signals.some((s) => s.kind === 'trust-downgrade'));
});

test('historySignals is empty for the earliest version and for unknown versions', () => {
  const rows = publishRows(packument);
  assert.deepEqual(historySignals({ name: 'demo-widget', version: '1.0.0' }, rows), []);
  assert.deepEqual(historySignals({ name: 'demo-widget', version: '9.9.9' }, rows), []);
  assert.deepEqual(historySignals({ name: 'other', version: '1.2.0' }, rows), []);
  assert.deepEqual(historySignals({ name: 'demo-widget', version: '1.2.0' }, []), []);
});

test('historySignals gives no downgrade for a trusted version', () => {
  const rows = [row('1.0.0', '2024-01-01T00:00:00.000Z', 'a', true), row('1.1.0', '2024-02-01T00:00:00.000Z', 'a', true)];
  assert.deepEqual(historySignals({ name: 'p', version: '1.1.0' }, rows), []);
});

test('historySignals gives no downgrade when nothing earlier was trusted', () => {
  const rows = [row('1.0.0', '2024-01-01T00:00:00.000Z', 'a', false), row('1.1.0', '2024-02-01T00:00:00.000Z', 'a', false)];
  assert.deepEqual(historySignals({ name: 'p', version: '1.1.0' }, rows), []);
});

test('historySignals does not flag a publisher who published earlier, or a null publisher', () => {
  const rows = [
    row('1.0.0', '2024-01-01T00:00:00.000Z', 'a', false),
    row('1.1.0', '2024-02-01T00:00:00.000Z', 'a', false),
    row('1.2.0', '2024-03-01T00:00:00.000Z', null, false),
  ];
  assert.deepEqual(historySignals({ name: 'p', version: '1.1.0' }, rows), []);
  assert.deepEqual(historySignals({ name: 'p', version: '1.2.0' }, rows), []);
});

test('historySignals orders by publishedAt, not semver (backport 1.0.1 after 2.0.0)', () => {
  const rows = [
    row('2.0.0', '2024-02-01T00:00:00.000Z', 'a', true),
    row('1.0.0', '2024-01-01T00:00:00.000Z', 'a', true),
    row('1.0.1', '2024-03-01T00:00:00.000Z', 'b', false),
  ];
  const signals = historySignals({ name: 'p', version: '1.0.1' }, rows);
  assert.deepEqual(signals.map((s) => s.kind).sort(), ['first-time-publisher', 'trust-downgrade']);
  // 2.0.0 sorts after 1.0.1 by semver but was published earlier than it, and 1.0.0 is earliest.
  assert.deepEqual(historySignals({ name: 'p', version: '1.0.0' }, rows), []);
  assert.deepEqual(historySignals({ name: 'p', version: '2.0.0' }, rows), []);
});

test('C-I1: a trusted locked version is never a first-time publisher, even when its publisher is new', () => {
  const rows = [row('1.0.0', '2024-01-01T00:00:00.000Z', 'alice', false), row('1.1.0', '2024-02-01T00:00:00.000Z', 'GitHub Actions', true)];
  assert.deepEqual(historySignals({ name: 'p', version: '1.1.0' }, rows), []);
});

test('historySignalsMany answers every locked entry exactly like historySignals, in input order', () => {
  const rows = [
    row('1.0.0', '2024-01-01T00:00:00.000Z', 'a', true),
    row('1.1.0', '2024-02-01T00:00:00.000Z', 'b', false),
    row('1.2.0', '2024-03-01T00:00:00.000Z', 'a', true),
    row('0.5.0', '2023-12-01T00:00:00.000Z', 'z', false, 'q'),
    row('0.6.0', '2023-12-02T00:00:00.000Z', 'y', false, 'q'),
  ];
  const locked = [
    { name: 'p', version: '1.2.0' },
    { name: 'q', version: '0.6.0' },
    { name: 'p', version: '1.1.0' },
    { name: 'p', version: '1.0.0' },
    { name: 'p', version: '9.9.9' },
    { name: 'none', version: '1.0.0' },
  ];
  const many = historySignalsMany(locked, rows);
  assert.equal(many.length, locked.length);
  locked.forEach((l, i) => assert.deepEqual(many[i], historySignals(l, rows), `${l.name}@${l.version}`));
  assert.ok(many[1]!.length > 0 && many[2]!.length > 0, 'the comparison is not vacuous');
});

test('S-H1: 5,000 locked versions of one name against 5,000 stored rows take under 200 ms', () => {
  const rows = Array.from({ length: 5000 }, (_, i) =>
    row(`1.0.${i}`, new Date(Date.UTC(2020, 0, 1) + i * 3_600_000).toISOString(), `acct${i % 7}`, i % 3 === 0),
  );
  const locked = rows.map((r) => ({ name: r.name, version: r.version }));
  const start = performance.now();
  const out = historySignalsMany(locked, rows);
  const ms = performance.now() - start;
  assert.equal(out.length, 5000);
  assert.ok(out.some((s) => s.length > 0));
  assert.ok(ms < 200, `took ${ms.toFixed(0)} ms`);
});

test('R49: signalsFromFacts matches historySignalsMany on every case the signals have', () => {
  const t = (day: number) => `2024-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
  const byName = new Map<string, PublishRow[]>([
    // trusted -> untrusted downgrade (1.1.0), new publisher (1.2.0), known publisher (1.3.0), trusted first-timer (1.4.0 -> [])
    ['p', [
      row('1.0.0', t(1), 'alice', true), row('1.1.0', t(2), 'alice', false), row('1.2.0', t(3), 'mallory', false),
      row('1.3.0', t(4), 'mallory', false), row('1.4.0', t(5), 'GitHub Actions', true),
    ]],
    // tied timestamps: 2.0.1 sorts after 2.0.0 by version, so it has an earlier row
    ['tie', [row('2.0.0', t(1), 'a', true), row('2.0.1', t(1), 'b', false)]],
    // a duplicated version: the first occurrence counts, the later (trusted, other publisher) one is ignored
    ['dup', [row('1.0.0', t(1), 'a', true), row('1.1.0', t(2), 'b', false), row('1.1.0', t(3), 'c', true)]],
    // null publishers never count as a new publisher
    ['nul', [row('1.0.0', t(1), null, false), row('1.1.0', t(2), null, false), row('1.2.0', t(3), 'z', false)]],
    ['empty', []],
  ].map(([n, rows]) => [n as string, (rows as PublishRow[]).map((r) => ({ ...r, name: n as string }))]));
  const sorted = [...byName.values()].flatMap((rows) => [...rows].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.version.localeCompare(b.version)));
  const locked = [
    ...['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0', '9.9.9'].map((version) => ({ name: 'p', version })),
    ...['2.0.0', '2.0.1'].map((version) => ({ name: 'tie', version })),
    ...['1.0.0', '1.1.0'].map((version) => ({ name: 'dup', version })),
    ...['1.0.0', '1.1.0', '1.2.0'].map((version) => ({ name: 'nul', version })),
    { name: 'empty', version: '1.0.0' },
    { name: 'no-history', version: '1.0.0' },
    { name: 'p', version: '1.1.0' }, // asked twice
  ];
  const facts = factsFromRows(locked, byName);
  const fromFacts = signalsFromFacts(locked, facts);
  assert.deepEqual(fromFacts, historySignalsMany(locked, sorted));
  const kinds = fromFacts.flat().map((s) => `${s.name}@${s.version}:${s.kind}`).sort();
  assert.deepEqual(kinds, [
    'nul@1.2.0:first-time-publisher',
    'p@1.1.0:trust-downgrade', 'p@1.1.0:trust-downgrade',
    'p@1.2.0:first-time-publisher', 'p@1.2.0:trust-downgrade', 'p@1.3.0:trust-downgrade',
    'tie@2.0.1:first-time-publisher', 'tie@2.0.1:trust-downgrade',
    'dup@1.1.0:first-time-publisher', 'dup@1.1.0:trust-downgrade',
  ].sort());
});

test('R49: signalsFromFacts gives [] for a locked version with no fact or a fact that was not found', () => {
  const locked = [{ name: 'a', version: '1.0.0' }, { name: 'b', version: '1.0.0' }];
  const miss = { name: 'b', version: '1.0.0', found: false, publisher: null, trusted: false, hasEarlier: false, trustedBefore: false, publisherSeenBefore: false };
  assert.deepEqual(signalsFromFacts(locked, [miss]), [[], []]);
});

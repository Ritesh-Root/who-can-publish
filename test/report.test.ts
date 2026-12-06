import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeBot } from '../src/core/bots.ts';
import { FIXES } from '../src/core/fixes.ts';
import { buildReport } from '../src/core/report.ts';
import type { HistoryState, ParsedLockfile, VersionFacts } from '../src/core/types.ts';

type VersionResult = VersionFacts | 'not-found' | 'failed';
type CollabResult = string[] | 'not-found' | 'failed';

const facts = (name: string, version: string, over: Partial<VersionFacts> = {}): VersionFacts => ({
  name, version, publisher: 'alice', trusted: false, provenance: false, installScript: false, ...over,
});
const history: HistoryState = { status: 'unavailable' };
const parsedOf = (
  pkgs: [string, string, boolean?][],
  over: Partial<ParsedLockfile> = {},
): ParsedLockfile => ({
  packages: pkgs.map(([name, version, hasInstallScript]) => ({ name, version, hasInstallScript: hasInstallScript ?? false })),
  skipped: { nonRegistry: 0, bundled: 0, invalid: 0 },
  mismatched: 0,
  unresolved: 0,
  ...over,
});

// a: alice+renovate-bot, trusted, provenance. b: alice+bob+dependabot[bot], lockfile install flag. c: bob, manifest install flag.
function base() {
  const parsed = parsedOf([['a', '1.0.0'], ['b', '2.0.0', true], ['c', '3.0.0']]);
  const versions = new Map<string, VersionResult>([
    ['a@1.0.0', facts('a', '1.0.0', { trusted: true, provenance: true })],
    ['b@2.0.0', facts('b', '2.0.0')],
    ['c@3.0.0', facts('c', '3.0.0', { installScript: true })],
  ]);
  const collaborators = new Map<string, CollabResult>([
    ['a', ['alice', 'renovate-bot']],
    ['b', ['alice', 'bob', 'dependabot[bot]']],
    ['c', ['bob']],
  ]);
  return { parsed, versions, collaborators, history };
}

test('counts distinct accounts across packages and the bot subset', () => {
  const r = buildReport(base());
  assert.equal(r.totals.packages, 3);
  assert.equal(r.totals.accounts, 4);
  assert.equal(r.totals.botAccounts, 2);
});

test('trusted, provenance and installScripts counts follow the fixtures (lockfile OR manifest flag)', () => {
  const r = buildReport(base());
  assert.equal(r.totals.trusted, 1);
  assert.equal(r.totals.provenance, 1);
  assert.equal(r.totals.installScripts, 2);
  const row = (n: string) => r.packages.find((p) => p.name === n)!;
  assert.equal(row('b').installScript, true);
  assert.equal(row('c').installScript, true);
  assert.equal(row('a').installScript, false);
});

test('concentration is counts only and exactly two keys', () => {
  const r = buildReport(base());
  assert.deepEqual(r.concentration, { maxPackagesPerAccount: 2, accountsWith10Plus: 0 });
  assert.deepEqual(Object.keys(r.concentration), ['maxPackagesPerAccount', 'accountsWith10Plus']);
});

test('accountsWith10Plus counts accounts on 10 or more packages', () => {
  const names = Array.from({ length: 10 }, (_, i) => `p${i}`);
  const parsed = parsedOf(names.map((n) => [n, '1.0.0']));
  const versions = new Map<string, VersionResult>(names.map((n) => [`${n}@1.0.0`, facts(n, '1.0.0')]));
  const collaborators = new Map<string, CollabResult>(names.map((n) => [n, ['busy', ...(n === 'p0' ? ['rare'] : [])]]));
  const r = buildReport({ parsed, versions, collaborators, history });
  assert.deepEqual(r.concentration, { maxPackagesPerAccount: 10, accountsWith10Plus: 1 });
});

test('the same package at two versions counts once per account', () => {
  const parsed = parsedOf([['a', '1.0.0'], ['a', '2.0.0']]);
  const versions = new Map<string, VersionResult>([
    ['a@1.0.0', facts('a', '1.0.0')],
    ['a@2.0.0', facts('a', '2.0.0')],
  ]);
  const r = buildReport({ parsed, versions, collaborators: new Map([['a', ['alice']]]), history });
  assert.equal(r.totals.packages, 2);
  assert.equal(r.concentration.maxPackagesPerAccount, 1);
});

test('topExposed lists only untrusted packages, most collaborators first, max 10', () => {
  const r = buildReport(base());
  assert.deepEqual(r.topExposed, [
    { name: 'b', version: '2.0.0', collaboratorCount: 3 },
    { name: 'c', version: '3.0.0', collaboratorCount: 1 },
  ]);

  const names = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, '0')}`);
  const parsed = parsedOf(names.map((n) => [n, '1.0.0']));
  const versions = new Map<string, VersionResult>(names.map((n) => [`${n}@1.0.0`, facts(n, '1.0.0')]));
  const collaborators = new Map<string, CollabResult>(names.map((n, i) => [n, Array.from({ length: i + 1 }, (_, j) => `u${j}`)]));
  const big = buildReport({ parsed, versions, collaborators, history });
  assert.equal(big.topExposed.length, 10);
  assert.equal(big.topExposed[0]!.name, 'p11');
  assert.equal(big.topExposed[0]!.collaboratorCount, 12);
});

test('not-found version counts notFound and drops the package row', () => {
  const b = base();
  b.versions.set('b@2.0.0', 'not-found');
  const r = buildReport(b);
  assert.equal(r.totals.notFound, 1);
  assert.equal(r.totals.failed, 0);
  assert.equal(r.totals.packages, 2);
  assert.equal(r.packages.some((p) => p.name === 'b'), false);
});

test('failed version counts failed and drops the package row', () => {
  const b = base();
  b.versions.set('c@3.0.0', 'failed');
  const r = buildReport(b);
  assert.equal(r.totals.failed, 1);
  assert.equal(r.totals.notFound, 0);
  assert.equal(r.packages.some((p) => p.name === 'c'), false);
});

test('unknown collaborators or a missing map entry count as notFound/failed, not as zero collaborators', () => {
  const b = base();
  b.collaborators.set('a', 'not-found');
  b.collaborators.set('c', 'failed');
  b.collaborators.delete('b');
  const r = buildReport(b);
  assert.equal(r.totals.notFound, 1);
  assert.equal(r.totals.failed, 2);
  assert.equal(r.packages.length, 0);
  assert.equal(r.totals.accounts, 0);
});

test('skips and mismatched are copied from the parsed lockfile', () => {
  const parsed = parsedOf([['a', '1.0.0']], { skipped: { nonRegistry: 3, bundled: 2, invalid: 1 }, mismatched: 4, unresolved: 5 });
  const r = buildReport({
    parsed,
    versions: new Map([['a@1.0.0', facts('a', '1.0.0')]]),
    collaborators: new Map([['a', ['alice']]]),
    history,
  });
  assert.equal(r.totals.nonRegistry, 3);
  assert.equal(r.totals.bundled, 2);
  assert.equal(r.totals.invalid, 1);
  assert.equal(r.totals.mismatched, 4);
  assert.equal(r.totals.unresolved, 5);
});

test('history passes through and fixes are the FIXES list', () => {
  const h: HistoryState = { status: 'pending', pendingPackages: 7 };
  const r = buildReport({ ...base(), history: h });
  assert.deepEqual(r.history, h);
  assert.deepEqual(r.fixes, FIXES);
});

test('package rows carry collaborators, publisher and flags', () => {
  const r = buildReport(base());
  assert.deepEqual(r.packages[0], {
    name: 'a', version: '1.0.0', collaborators: ['alice', 'renovate-bot'], publisher: 'alice',
    trusted: true, provenance: true, installScript: false,
  });
});

test('no-ranking guard: no account-keyed counts anywhere in the report', () => {
  const r = buildReport(base());
  assert.deepEqual(Object.keys(r.concentration), ['maxPackagesPerAccount', 'accountsWith10Plus']);
  const arrays = Object.entries(r).filter(([, v]) => Array.isArray(v)).map(([k]) => k).sort();
  assert.deepEqual(arrays, ['fixes', 'packages', 'topExposed']);
  for (const row of r.topExposed) {
    assert.deepEqual(Object.keys(row), ['name', 'version', 'collaboratorCount']);
  }
  assert.deepEqual(Object.keys(r.totals).sort(), [
    'accounts', 'botAccounts', 'bundled', 'failed', 'installScripts', 'invalid', 'mismatched',
    'nonRegistry', 'notFound', 'packages', 'provenance', 'trusted', 'unresolved',
  ]);
});

test('looksLikeBot matches bot accounts and not lookalike names', () => {
  for (const a of ['renovate-bot', 'dependabot[bot]', 'bot-releases', 'Release.Bot', 'ci_bot_user']) {
    assert.equal(looksLikeBot(a), true, a);
  }
  for (const a of ['abbott', 'robotics-dev', 'bottle', 'alice']) {
    assert.equal(looksLikeBot(a), false, a);
  }
});

test('every fix has a title, detail and https docsUrl', () => {
  assert.equal(FIXES.length, 5);
  for (const f of FIXES) {
    assert.ok(f.id && f.title && f.detail, f.id);
    assert.ok(f.docsUrl.startsWith('https://'), f.docsUrl);
  }
  assert.equal(new Set(FIXES.map((f) => f.id)).size, FIXES.length);
});

test('fix details name the exact config keys and units', () => {
  const text = FIXES.map((f) => f.detail).join('\n');
  for (const s of ['min-release-age', 'minimumReleaseAge', 'ignore-scripts', 'allowBuilds', 'trustPolicy: no-downgrade', 'days', 'minutes']) {
    assert.ok(text.includes(s), s);
  }
});

test('C-M1: fix settings live on the fixes themselves, with the values the page showed before', () => {
  assert.deepEqual(
    FIXES.filter((f) => f.setting !== undefined).map((f) => [f.id, f.setting]),
    [
      ['release-age-cooldown', 'min-release-age'],
      ['install-scripts', 'ignore-scripts=true'],
      ['pnpm-trust-policy', 'trustPolicy: no-downgrade'],
    ],
  );
  assert.equal(FIXES.length, 5);
});

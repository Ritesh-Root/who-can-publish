import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_FILE_BYTES,
  MAX_POSTS,
  POLL_INTERVAL_MS,
  barFraction,
  concentrationLine,
  errorForStatus,
  historyView,
  httpsUrl,
  barcodeBars,
  MAX_BARS,
  overlayLocalCounts,
  percent,
  plural,
  unresolvedNote,
  recentWeeks,
  toRequestBody,
  trendPath,
} from '../web/helpers.ts';
import type { Report } from '../src/core/report.ts';
import type { ParsedLockfile } from '../src/core/types.ts';

const parsed: ParsedLockfile = {
  packages: [
    { name: 'react', version: '19.3.1', hasInstallScript: false },
    { name: '@scope/x', version: '1.0.0', hasInstallScript: true },
  ],
  skipped: { nonRegistry: 2, bundled: 1, invalid: 3 },
  mismatched: 4,
  unresolved: 5,
};

test('toRequestBody sends only name, version and hasInstallScript', () => {
  // extra fields a parser might add must never reach the wire
  const noisy = { ...parsed, packages: parsed.packages.map((p) => ({ ...p, resolved: 'https://x', integrity: 'sha512-x' })) };
  const body = toRequestBody(noisy);
  assert.deepEqual(Object.keys(body), ['packages']);
  for (const p of body.packages) assert.deepEqual(Object.keys(p).sort(), ['hasInstallScript', 'name', 'version']);
  assert.deepEqual(body.packages[1], { name: '@scope/x', version: '1.0.0', hasInstallScript: true });
});

test('trendPath is empty for no points and starts with M for three', () => {
  assert.equal(trendPath([], 100, 50), '');
  const d = trendPath(
    [
      { week: '2026-01-05T00:00:00.000Z', total: 10, trusted: 1 },
      { week: '2026-01-12T00:00:00.000Z', total: 10, trusted: 2 },
      { week: '2026-01-19T00:00:00.000Z', total: 0, trusted: 0 },
    ],
    100,
    50,
  );
  assert.match(d, /^M/);
  // max share sits at the top edge, a zero-total week at the bottom, x spans the width
  assert.equal(d, 'M0,25 L50,0 L100,50');
});

test('trendPath with one point stays inside the box', () => {
  assert.equal(trendPath([{ week: 'w', total: 4, trusted: 0 }], 100, 50), 'M0,50');
});

test('recentWeeks keeps the last n points', () => {
  const pts = [1, 2, 3, 4].map((i) => ({ week: `w${i}`, total: i, trusted: 0 }));
  assert.deepEqual(recentWeeks(pts, 2).map((p) => p.week), ['w3', 'w4']);
  assert.equal(recentWeeks(pts, 10).length, 4);
});

test('percent rounds, guards zero totals and marks tiny shares', () => {
  assert.equal(percent(0, 0), '0%');
  assert.equal(percent(1, 3), '33%');
  assert.equal(percent(1, 1000), '<1%');
  assert.equal(percent(0, 10), '0%');
  assert.equal(percent(999, 1000), '>99%');
  assert.equal(percent(10, 10), '100%');
});

test('barFraction scales to the max and clamps', () => {
  assert.equal(barFraction(5, 10), 0.5);
  assert.equal(barFraction(0, 0), 0);
  assert.equal(barFraction(20, 10), 1);
});

test('plural picks the singular only for 1', () => {
  assert.equal(plural(1, 'account'), '1 account');
  assert.equal(plural(0, 'account'), '0 accounts');
  assert.equal(plural(1200, 'package'), '1,200 packages');
});

test('overlayLocalCounts copies lockfile-only counts onto the server report', () => {
  const report = { totals: { packages: 2, nonRegistry: 0, bundled: 0, invalid: 0, mismatched: 0, unresolved: 0 } } as unknown as Report;
  const out = overlayLocalCounts(report, parsed);
  assert.deepEqual(out.totals, { packages: 2, nonRegistry: 2, bundled: 1, invalid: 3, mismatched: 4, unresolved: 5 });
  assert.equal(report.totals.nonRegistry, 0, 'input is not mutated');
});

test('concentrationLine gives counts only', () => {
  assert.equal(concentrationLine({ maxPackagesPerAccount: 29, accountsWith10Plus: 1 }), '1 account can publish 29 of your packages.');
  assert.equal(
    concentrationLine({ maxPackagesPerAccount: 29, accountsWith10Plus: 3 }),
    '3 accounts can each publish 10 or more of your packages; the most any one account can publish is 29.',
  );
  assert.equal(concentrationLine({ maxPackagesPerAccount: 4, accountsWith10Plus: 0 }), 'No account can publish more than 4 of your packages.');
  assert.equal(concentrationLine({ maxPackagesPerAccount: 0, accountsWith10Plus: 0 }), '');
});

test('historyView covers ready, partial, pending, exhausted, stopped and unavailable', () => {
  const sig = { kind: 'trust-downgrade' as const, name: 'a', version: '1.0.0', publisher: 'bob' };
  assert.deepEqual(historyView({ status: 'ready', signals: [] }, 'polling'), {
    tone: 'ready',
    message: 'No trust downgrades or first-time publishers in your locked versions.',
    scanning: false,
  });
  assert.deepEqual(historyView({ status: 'ready', signals: [sig] }, 'polling'), {
    tone: 'ready',
    message: '1 history signal in your locked versions.',
    scanning: false,
  });
  const partial = historyView({ status: 'ready', signals: [], unavailablePackages: 2 }, 'polling');
  assert.equal(partial.tone, 'ready');
  assert.equal(partial.message, 'History is unavailable for 2 packages. None of the others show a trust downgrade or first-time publisher.');
  assert.doesNotMatch(partial.message, /^No /);
  assert.deepEqual(historyView({ status: 'pending', pendingPackages: 7 }, 'polling'), {
    tone: 'pending',
    message: 'History: backfilling 7 packages, checking again in 15 s',
    scanning: true,
  });
  assert.deepEqual(historyView({ status: 'pending', pendingPackages: 7 }, 'exhausted'), {
    tone: 'pending',
    message: 'History still backfilling. Reload later.',
    scanning: false,
  });
  // a failed poll stops for good: no promise of another check, scan off
  assert.deepEqual(historyView({ status: 'pending', pendingPackages: 7 }, 'stopped'), {
    tone: 'pending',
    message: 'History check stopped. Reload later.',
    scanning: false,
  });
  assert.deepEqual(historyView({ status: 'unavailable' }, 'polling'), {
    tone: 'unavailable',
    message: 'History signals unavailable right now.',
    scanning: false,
  });
});

test('httpsUrl accepts only https links', () => {
  assert.equal(httpsUrl('https://docs.npmjs.com/trusted-publishers'), 'https://docs.npmjs.com/trusted-publishers');
  assert.equal(httpsUrl('javascript:alert(1)'), null);
  assert.equal(httpsUrl('http://example.com/'), null);
  assert.equal(httpsUrl('not a url'), null);
  assert.equal(httpsUrl(''), null);
  assert.equal(httpsUrl(42 as unknown as string), null);
});

test('barcodeBars caps the strip and keeps the bot share', () => {
  assert.equal(MAX_BARS, 500);
  assert.deepEqual(barcodeBars(18, 1), { plain: 17, bots: 1 });
  assert.deepEqual(barcodeBars(0, 0), { plain: 0, bots: 0 });
  const big = barcodeBars(10_000, 1_000);
  assert.equal(big.plain + big.bots, 500);
  assert.equal(big.bots, 50);
  // a single bot in a huge app still shows
  assert.equal(barcodeBars(100_000, 1).bots, 1);
});

test('errorForStatus maps server answers to plain messages', () => {
  assert.equal(errorForStatus(429), 'Too many requests from your network. Try again in a minute.');
  assert.equal(errorForStatus(503), 'The server is busy. Try again in a few seconds.');
  assert.match(errorForStatus(413), /CLI/);
  assert.match(errorForStatus(500), /HTTP 500/);
});

test('polling stays under the rate limit and inside two minutes', () => {
  assert.ok(MAX_POSTS <= 9);
  assert.ok((MAX_POSTS - 1) * POLL_INTERVAL_MS <= 120_000);
  assert.equal(MAX_FILE_BYTES, 10 * 1024 * 1024);
});

test('S-L4: unresolvedNote is empty for 0 and says the names were looked up on the public registry otherwise', () => {
  assert.equal(unresolvedNote(0), '');
  assert.match(unresolvedNote(1), /^1 entry in this lockfile has no resolved URL, so its name was looked up on the public npm registry\./);
  assert.match(unresolvedNote(3), /^3 entries in this lockfile have no resolved URL, so their names were looked up on the public npm registry\./);
});

// Pure helpers for the report page. No DOM access here, so tests can import this module directly.
import type { Report } from '../src/core/report.ts';
import type { HistoryState, LockedPackage, ParsedLockfile } from '../src/core/types.ts';
import type { TrendPoint } from '../src/server/store.ts';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PACKAGES = 5000; // the server's per-request cap
export const POLL_INTERVAL_MS = 15_000;
export const MAX_POSTS = 9; // first POST plus 8 polls: 2 minutes, under the 10/min rate limit
export const TREND_WEEKS = 156;

/** The only data that leaves the page: public name@version pairs and the install-script flag. */
export function toRequestBody(parsed: ParsedLockfile): { packages: LockedPackage[] } {
  return { packages: parsed.packages.map(({ name, version, hasInstallScript }) => ({ name, version, hasInstallScript })) };
}

/** Shown next to the privacy note: without `resolved`, the name in the lockfile is trusted as public. */
export function unresolvedNote(n: number): string {
  if (n <= 0) return '';
  return `${n === 1 ? '1 entry in this lockfile has' : `${n.toLocaleString('en-US')} entries in this lockfile have`} no resolved URL, so ${n === 1 ? 'its name was' : 'their names were'} looked up on the public npm registry. If any is a private package, its name was sent.`;
}

/** The server never sees the lockfile, so these counts come from the local parse. */
export function overlayLocalCounts(report: Report, parsed: ParsedLockfile): Report {
  return {
    ...report,
    totals: { ...report.totals, ...parsed.skipped, mismatched: parsed.mismatched, unresolved: parsed.unresolved },
  };
}

const share = (p: TrendPoint) => (p.total > 0 ? p.trusted / p.total : 0);

export function recentWeeks(points: TrendPoint[], n: number): TrendPoint[] {
  return points.slice(-n);
}

/** SVG path of the weekly trusted share, scaled so the highest week touches the top. */
export function trendPath(points: TrendPoint[], w: number, h: number): string {
  if (points.length === 0) return '';
  const max = Math.max(...points.map(share)) || 1;
  const step = points.length > 1 ? w / (points.length - 1) : 0;
  const r = (n: number) => Math.round(n * 100) / 100;
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${r(i * step)},${r(h - (share(p) / max) * h)}`).join(' ');
}

export function trendShare(p: TrendPoint): number {
  return share(p);
}

export function percent(part: number, total: number): string {
  if (total <= 0 || part <= 0) return '0%';
  const v = (part / total) * 100;
  if (v < 1) return '<1%';
  if (v > 99 && part < total) return '>99%';
  return `${Math.round(v)}%`;
}

export function barFraction(value: number, max: number): number {
  return max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
}

export function plural(n: number, word: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? word : `${word}s`}`;
}

// Counts only, never names: no account is ranked at app level.
export function concentrationLine(c: Report['concentration']): string {
  const max = c.maxPackagesPerAccount;
  if (max === 0) return '';
  if (c.accountsWith10Plus === 0) return `No account can publish more than ${max} of your packages.`;
  if (c.accountsWith10Plus === 1) return `1 account can publish ${max} of your packages.`;
  return `${c.accountsWith10Plus.toLocaleString('en-US')} accounts can each publish 10 or more of your packages; the most any one account can publish is ${max}.`;
}

export type HistoryTone = 'ready' | 'pending' | 'unavailable';
/** polling: more checks will follow; exhausted: gave up after 2 minutes; stopped: a check failed, no more will run. */
export type PollState = 'polling' | 'exhausted' | 'stopped';

/** One summary line for the history panel, and whether the pending scan bar should run. */
export function historyView(h: HistoryState, poll: PollState): { tone: HistoryTone; message: string; scanning: boolean } {
  if (h.status === 'pending') {
    const message =
      poll === 'polling'
        ? `History: backfilling ${plural(h.pendingPackages, 'package')}, checking again in ${POLL_INTERVAL_MS / 1000} s`
        : poll === 'exhausted'
          ? 'History still backfilling. Reload later.'
          : 'History check stopped. Reload later.';
    return { tone: 'pending', message, scanning: poll === 'polling' };
  }
  if (h.status === 'unavailable') return { tone: 'unavailable', message: 'History signals unavailable right now.', scanning: false };
  const missing = h.unavailablePackages ?? 0;
  if (missing > 0) {
    // Never claim a clean result for the whole app when part of it is unknown.
    const rest = h.signals.length > 0 ? `${plural(h.signals.length, 'history signal')} in the others.` : 'None of the others show a trust downgrade or first-time publisher.';
    return { tone: 'ready', message: `History is unavailable for ${plural(missing, 'package')}. ${rest}`, scanning: false };
  }
  if (h.signals.length === 0) return { tone: 'ready', message: 'No trust downgrades or first-time publishers in your locked versions.', scanning: false };
  return { tone: 'ready', message: `${plural(h.signals.length, 'history signal')} in your locked versions.`, scanning: false };
}

/** The URL if it parses and is https, else null: links from the API never become javascript: or http: hrefs. */
export function httpsUrl(value: string): string | null {
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

export const MAX_BARS = 500;

/** Bar counts for the barcode strip, capped; the bot share is kept and a non-zero bot count shows at least one bar. */
export function barcodeBars(accounts: number, botAccounts: number): { plain: number; bots: number } {
  if (accounts <= MAX_BARS) return { plain: accounts - botAccounts, bots: botAccounts };
  const bots = botAccounts > 0 ? Math.max(1, Math.round((botAccounts / accounts) * MAX_BARS)) : 0;
  return { plain: MAX_BARS - bots, bots };
}

export function errorForStatus(status: number): string {
  switch (status) {
    case 429:
      return 'Too many requests from your network. Try again in a minute.';
    case 503:
      return 'The server is busy. Try again in a few seconds.';
    case 413:
      return 'This lockfile is too large to check here. Run the CLI instead: npx who-can-publish';
    case 400:
    case 415:
      return 'The server could not read the package list. Reload the page and try again.';
    default:
      return `The server could not build the report (HTTP ${status}). Try again in a moment.`;
  }
}

import type { HistorySignal, PublishRow } from './types.ts';

type Obj = Record<string, unknown>;

const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'];

function isObj(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// Never reads or returns `email`: only the account name leaves this function.
export function publishRows(packument: unknown): PublishRow[] {
  if (!isObj(packument) || typeof packument.name !== 'string') return [];
  const { name, versions, time } = packument;
  if (!isObj(versions) || !isObj(time)) return [];

  const rows: PublishRow[] = [];
  for (const [version, v] of Object.entries(versions)) {
    if (!isObj(v)) continue;
    const stamp = time[version];
    if (typeof stamp !== 'string') continue;
    const ms = Date.parse(stamp);
    if (Number.isNaN(ms)) continue;

    const user = isObj(v._npmUser) ? v._npmUser : {};
    const dist = isObj(v.dist) ? v.dist : {};
    const scripts = isObj(v.scripts) ? v.scripts : {};
    rows.push({
      name,
      version,
      publishedAt: new Date(ms).toISOString(),
      publisher: typeof user.name === 'string' && user.name !== '' ? user.name : null,
      trusted: isObj(user.trustedPublisher),
      provenance: dist.attestations != null,
      installScript: INSTALL_HOOKS.some((h) => scripts[h] != null),
    });
  }
  return rows;
}

export function historySignals(locked: { name: string; version: string }, rows: PublishRow[]): HistorySignal[] {
  // Array.prototype.sort is stable, so equal timestamps keep input order.
  const pkg = rows
    .filter((r) => r.name === locked.name)
    .sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
  const idx = pkg.findIndex((r) => r.version === locked.version);
  if (idx <= 0) return [];

  const row = pkg[idx]!;
  const earlier = pkg.slice(0, idx);
  const out: HistorySignal[] = [];
  const signal = (kind: HistorySignal['kind']): HistorySignal => ({ kind, name: row.name, version: row.version, publisher: row.publisher });

  if (!row.trusted && earlier.some((r) => r.trusted)) out.push(signal('trust-downgrade'));
  if (row.publisher !== null && !earlier.some((r) => r.publisher === row.publisher)) out.push(signal('first-time-publisher'));
  return out;
}

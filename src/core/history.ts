import type { HistoryFact, HistorySignal, PublishRow } from './types.ts';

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

type Locked = { name: string; version: string };

/**
 * Signals for many locked versions at once, aligned with `locked`. Each name's rows are sorted once (dates parsed
 * once) and walked with running "any trusted so far" and "publishers seen so far" state, so the cost is
 * O(R log R + P) instead of a sort per locked version.
 */
export function historySignalsMany(locked: Locked[], rows: PublishRow[]): HistorySignal[][] {
  const out: HistorySignal[][] = locked.map(() => []);
  const wanted = new Map<string, Map<string, number[]>>(); // name -> version -> indexes into `locked`
  locked.forEach((l, i) => {
    const versions = wanted.get(l.name) ?? new Map<string, number[]>();
    wanted.set(l.name, versions);
    const at = versions.get(l.version) ?? [];
    versions.set(l.version, at);
    at.push(i);
  });
  const byName = new Map<string, { row: PublishRow; t: number }[]>();
  for (const row of rows) {
    if (!wanted.has(row.name)) continue;
    const list = byName.get(row.name) ?? [];
    byName.set(row.name, list);
    list.push({ row, t: Date.parse(row.publishedAt) });
  }
  for (const [name, list] of byName) {
    // Array.prototype.sort is stable, so equal timestamps keep input order.
    list.sort((a, b) => a.t - b.t);
    const versions = wanted.get(name)!;
    const answered = new Set<string>(); // the first row of a version is the one that counts
    const publishers = new Set<string>();
    let anyTrusted = false;
    list.forEach(({ row }, idx) => {
      const asked = versions.get(row.version);
      if (asked && !answered.has(row.version)) {
        answered.add(row.version);
        if (idx > 0) {
          const signal = (kind: HistorySignal['kind']): HistorySignal => ({ kind, name: row.name, version: row.version, publisher: row.publisher });
          const found: HistorySignal[] = [];
          if (!row.trusted && anyTrusted) found.push(signal('trust-downgrade'));
          // A trusted publish is judged by trust, not by who signed it: its publisher is a workflow, not an account.
          if (!row.trusted && row.publisher !== null && !publishers.has(row.publisher)) found.push(signal('first-time-publisher'));
          for (const i of asked) out[i] = [...found];
        }
      }
      if (row.trusted) anyTrusted = true;
      if (row.publisher !== null) publishers.add(row.publisher);
    });
  }
  return out;
}

/**
 * The same signals as `historySignalsMany`, from per-version facts the database already computed, so no history
 * rows cross the network. Aligned with `locked`; a version with no fact, or a fact that was not found, gives [].
 */
export function signalsFromFacts(locked: Locked[], facts: HistoryFact[]): HistorySignal[][] {
  const byKey = new Map(facts.map((f) => [`${f.name}\0${f.version}`, f]));
  return locked.map((l) => {
    const f = byKey.get(`${l.name}\0${l.version}`);
    if (!f || !f.found || !f.hasEarlier || f.trusted) return []; // both signals need an untrusted locked row that is not the first
    const signal = (kind: HistorySignal['kind']): HistorySignal => ({ kind, name: l.name, version: l.version, publisher: f.publisher });
    const found: HistorySignal[] = [];
    if (f.trustedBefore) found.push(signal('trust-downgrade'));
    if (f.publisher !== null && !f.publisherSeenBefore) found.push(signal('first-time-publisher'));
    return found;
  });
}

export function historySignals(locked: Locked, rows: PublishRow[]): HistorySignal[] {
  return historySignalsMany([locked], rows)[0]!;
}

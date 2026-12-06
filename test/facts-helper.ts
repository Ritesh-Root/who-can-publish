import type { HistoryFact, PublishRow } from '../src/core/types.ts';

/**
 * In-memory twin of the store's historyFacts SQL, for tests: same rules, no database.
 * A name present in `byName` has history (history_at set), even with no rows. Row order does not matter.
 */
export function factsFromRows(pairs: { name: string; version: string }[], byName: Map<string, PublishRow[]>): HistoryFact[] {
  const out: HistoryFact[] = [];
  const seen = new Set<string>();
  const key = (r: { publishedAt: string; version: string }) => [Date.parse(r.publishedAt), r.version] as const;
  const before = (a: PublishRow, b: PublishRow) => {
    const [ta, va] = key(a);
    const [tb, vb] = key(b);
    return ta < tb || (ta === tb && va < vb);
  };
  for (const { name, version } of pairs) {
    const rows = byName.get(name);
    if (!rows || seen.has(`${name}\0${version}`)) continue;
    seen.add(`${name}\0${version}`);
    const locked = rows.filter((r) => r.version === version).sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt))[0];
    if (!locked) {
      out.push({ name, version, found: false, publisher: null, trusted: false, hasEarlier: false, trustedBefore: false, publisherSeenBefore: false });
      continue;
    }
    const earlier = rows.filter((r) => before(r, locked));
    out.push({
      name,
      version,
      found: true,
      publisher: locked.publisher,
      trusted: locked.trusted,
      hasEarlier: earlier.length > 0,
      trustedBefore: earlier.some((r) => r.trusted),
      publisherSeenBefore: locked.publisher !== null && earlier.some((r) => r.publisher === locked.publisher),
    });
  }
  return out;
}

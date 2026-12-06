// Local dev server for the report page: `npm run dev` (builds first). In-memory store, real npm registry.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { registryFacts } from '../src/core/facts.ts';
import { userAgent } from '../src/core/user-agent.ts';
import type { HistoryFact, PublishRow } from '../src/core/types.ts';
import { createHandler } from '../src/server/app.ts';
import { createBackfill } from '../src/server/backfill.ts';
import { cachedFacts } from '../src/server/facts-cache.ts';
import type { Store, TrendPoint } from '../src/server/store.ts';

const DAY = 86_400_000;

/** Monday 00:00 UTC of the week holding `iso`, as an ISO timestamp (same shape as the database view). */
export function weekOf(iso: string): string {
  const d = new Date(iso);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  return new Date(midnight - sinceMonday * DAY).toISOString();
}

export function memoryStore(): Store {
  const rows = new Map<string, PublishRow[]>();
  const unavailable = new Set<string>();
  return {
    // Same rules as the Postgres store: "before" is (publishedAt, version); the first row of a version is the locked one.
    async historyFacts(pairs) {
      const out: HistoryFact[] = [];
      const seen = new Set<string>();
      for (const { name, version } of pairs) {
        const list = rows.get(name);
        const dup = `${name}\0${version}`;
        if (!list || seen.has(dup)) continue;
        seen.add(dup);
        const at = (r: PublishRow) => Date.parse(r.publishedAt);
        const locked = list.filter((r) => r.version === version).sort((a, b) => at(a) - at(b))[0];
        const earlier = locked ? list.filter((r) => at(r) < at(locked) || (at(r) === at(locked) && r.version < locked.version)) : [];
        out.push({
          name,
          version,
          found: locked !== undefined,
          publisher: locked?.publisher ?? null,
          trusted: locked?.trusted ?? false,
          hasEarlier: earlier.length > 0,
          trustedBefore: earlier.some((r) => r.trusted),
          publisherSeenBefore: locked?.publisher != null && earlier.some((r) => r.publisher === locked.publisher),
        });
      }
      return out;
    },
    async saveHistory(name, saved) {
      rows.set(name, saved);
      unavailable.delete(name);
    },
    async markUnavailable(name) {
      unavailable.add(name);
    },
    async unavailable(names) {
      return new Set(names.filter((n) => unavailable.has(n)));
    },
    async trend() {
      const weeks = new Map<string, TrendPoint>();
      for (const list of rows.values()) {
        for (const r of list) {
          const week = weekOf(r.publishedAt);
          const p = weeks.get(week) ?? { week, total: 0, trusted: 0 };
          p.total++;
          if (r.trusted) p.trusted++;
          weeks.set(week, p);
        }
      }
      return [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week));
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const agent = userAgent(version);
  const raw = process.env.PORT;
  const port = raw ? Number(raw) : 8787;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write('PORT must be an integer from 1 to 65535\n');
    process.exit(2);
  }

  const store = memoryStore();
  const backfill = createBackfill({ store, userAgent: agent, concurrency: 1 });
  const facts = cachedFacts(registryFacts({ userAgent: agent }));
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const server = createServer(createHandler({ store, backfill, facts, allowedHosts, staticRoot: root, trustProxy: false }));
  server.listen(port, '127.0.0.1', () => process.stdout.write(`who-can-publish dev server: http://127.0.0.1:${port}/\n`));
}

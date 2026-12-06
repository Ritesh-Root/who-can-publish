import pg from 'pg';
import type { HistoryFact, PublishRow } from '../core/types.ts';

export type TrendPoint = { week: string; total: number; trusted: number };

export interface Store {
  /** One fact per distinct requested pair whose name has stored history; computed in SQL so no history rows travel. */
  historyFacts(pairs: { name: string; version: string }[]): Promise<HistoryFact[]>;
  saveHistory(name: string, rows: PublishRow[]): Promise<void>;
  markUnavailable(name: string): Promise<void>;
  unavailable(names: string[]): Promise<Set<string>>;
  trend(): Promise<TrendPoint[]>;
}

type PublishRecord = {
  name: string;
  version: string;
  published_at: Date;
  publisher: string | null;
  trusted: boolean;
  provenance: boolean;
  install_script: boolean;
};

const BATCH = 1000;
const REFRESH_TIMEOUT_MS = 15 * 60_000;

const noop = () => {};
const TLS_ERROR = 'DATABASE_URL has unsupported TLS parameters';

// The connection string would override our ssl option, so refuse anything that weakens or reshapes TLS.
// Messages never include the URL: it carries credentials.
function assertSafeTls(databaseUrl: string): void {
  let params: URLSearchParams;
  try {
    params = new URL(databaseUrl).searchParams;
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  const mode = params.get('sslmode');
  if (
    params.has('uselibpqcompat') ||
    params.has('ssl') ||
    params.has('sslnegotiation') ||
    (mode !== null && mode !== 'require' && mode !== 'verify-full')
  ) {
    throw new Error(TLS_ERROR);
  }
}

// refreshTrend and countSaved are only for the seed script, so they stay off the Store interface that app tests fake.
export type PgStore = Store & { close(): Promise<void>; refreshTrend(): Promise<void>; countSaved(names: string[]): Promise<number> };

export function pgStore(databaseUrl: string): PgStore {
  return createPgStore(databaseUrl, (cfg) => new pg.Pool(cfg));
}

// Pool factory is injectable so unit tests run without a database.
export function createPgStore(
  databaseUrl: string,
  makePool: (cfg: pg.PoolConfig) => pg.Pool,
): PgStore {
  assertSafeTls(databaseUrl);
  const pool = makePool({ connectionString: databaseUrl, max: 5, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 5000, query_timeout: 10000 });
  // An idle client dying must not crash the process; its details may hold the connection string.
  pool.on('error', noop);

  return {
    async historyFacts(pairs) {
      if (pairs.length === 0) return [];
      // `l` is the locked version's first row; "before" is the (published_at, version) order the history is read in.
      // With no locked row the tuple compares are NULL, so every EXISTS is false.
      const { rows } = await pool.query<{
        name: string; version: string; found: boolean; publisher: string | null; trusted: boolean;
        has_earlier: boolean; trusted_before: boolean; publisher_seen_before: boolean;
      }>(
        `SELECT q.name, q.version, l.version IS NOT NULL AS found, l.publisher, COALESCE(l.trusted, false) AS trusted,
                b.has_earlier, b.trusted_before, b.publisher_seen_before
           FROM (SELECT DISTINCT n AS name, v AS version FROM unnest($1::text[], $2::text[]) AS u(n, v)) q
           JOIN packages k ON k.name = q.name AND k.history_at IS NOT NULL
           LEFT JOIN LATERAL (
             SELECT p.version, p.published_at, p.publisher, p.trusted
               FROM publishes p
              WHERE p.name = q.name AND p.version = q.version
              ORDER BY p.published_at
              LIMIT 1
           ) l ON true
           CROSS JOIN LATERAL (
             SELECT EXISTS (SELECT 1 FROM publishes e WHERE e.name = q.name AND (e.published_at, e.version) < (l.published_at, l.version)) AS has_earlier,
                    EXISTS (SELECT 1 FROM publishes e WHERE e.name = q.name AND (e.published_at, e.version) < (l.published_at, l.version) AND e.trusted) AS trusted_before,
                    EXISTS (SELECT 1 FROM publishes e WHERE e.name = q.name AND (e.published_at, e.version) < (l.published_at, l.version) AND e.publisher = l.publisher) AS publisher_seen_before
           ) b`,
        [pairs.map((p) => p.name), pairs.map((p) => p.version)],
      );
      return rows.map((r) => ({
        name: r.name,
        version: r.version,
        found: r.found,
        publisher: r.publisher ?? null,
        trusted: r.trusted,
        hasEarlier: r.has_earlier,
        trustedBefore: r.trusted_before,
        publisherSeenBefore: r.publisher_seen_before,
      }));
    },

    async saveHistory(name, rows) {
      const client = await pool.connect();
      client.on('error', noop);
      let failure: Error | undefined;
      try {
        await client.query('BEGIN');
        for (let i = 0; i < rows.length; i += BATCH) {
          const b = rows.slice(i, i + BATCH);
          await client.query(
            `INSERT INTO publishes (name, version, published_at, publisher, trusted, provenance, install_script)
             SELECT * FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[], $5::boolean[], $6::boolean[], $7::boolean[])
             ON CONFLICT DO NOTHING`,
            [
              b.map((r) => r.name),
              b.map((r) => r.version),
              b.map((r) => r.publishedAt),
              b.map((r) => r.publisher),
              b.map((r) => r.trusted),
              b.map((r) => r.provenance),
              b.map((r) => r.installScript),
            ],
          );
        }
        await client.query(
          `INSERT INTO packages (name, history_at, unavailable) VALUES ($1, now(), false)
           ON CONFLICT (name) DO UPDATE SET history_at = now(), unavailable = false`,
          [name],
        );
        await client.query('COMMIT');
      } catch (err) {
        failure = err instanceof Error ? err : new Error('saveHistory failed');
        await client.query('ROLLBACK').catch(noop);
        throw err;
      } finally {
        client.removeListener('error', noop);
        // Passing an error makes the pool discard the client instead of reusing it.
        if (failure) client.release(failure);
        else client.release();
      }
    },

    async markUnavailable(name) {
      await pool.query(
        `INSERT INTO packages (name, unavailable, unavailable_at) VALUES ($1, true, now())
         ON CONFLICT (name) DO UPDATE SET unavailable = true, unavailable_at = now()`,
        [name],
      );
    },

    async unavailable(names) {
      if (names.length === 0) return new Set();
      // Flagged names are retried after a day, so one oversized or flaky packument does not hide history forever.
      const { rows } = await pool.query<{ name: string }>(
        "SELECT name FROM packages WHERE name = ANY($1::text[]) AND unavailable AND unavailable_at > now() - interval '24 hours'",
        [names],
      );
      return new Set(rows.map((r) => r.name));
    },

    async trend() {
      const { rows } = await pool.query<{ week: Date; total: string; trusted: string }>(
        'SELECT week, total, trusted FROM trusted_weekly ORDER BY week',
      );
      return rows.map((r) => ({ week: r.week.toISOString(), total: Number(r.total), trusted: Number(r.trusted) }));
    },

    // A CALL cannot run inside a transaction, so this goes through the pool, not a BEGIN block.
    // A full-range refresh over seeded history outlasts the pool's 10 s limit, so it gets its own.
    async refreshTrend() {
      // pg reads query_timeout per query at runtime, but @types/pg omits it from QueryConfig.
      const call = { text: "CALL refresh_continuous_aggregate('trusted_weekly', NULL, NULL)", query_timeout: REFRESH_TIMEOUT_MS };
      await pool.query(call as pg.QueryConfig);
    },

    // How many of these names have history stored; one cheap query, unlike reading every row back.
    async countSaved(names) {
      if (names.length === 0) return 0;
      const { rows } = await pool.query<{ count: string }>(
        'SELECT count(*) FROM packages WHERE name = ANY($1::text[]) AND history_at IS NOT NULL',
        [names],
      );
      return Number(rows[0]?.count ?? 0);
    },

    close: () => pool.end(),
  };
}

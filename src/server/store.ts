import pg from 'pg';
import type { PublishRow } from '../core/types.ts';

export type TrendPoint = { week: string; total: number; trusted: number };

export interface Store {
  history(names: string[]): Promise<Map<string, PublishRow[]>>;
  saveHistory(name: string, rows: PublishRow[]): Promise<void>;
  markUnavailable(name: string): Promise<void>;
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

export function pgStore(databaseUrl: string): Store & { close(): Promise<void> } {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 5, ssl: { rejectUnauthorized: true } });

  return {
    async history(names) {
      const out = new Map<string, PublishRow[]>();
      if (names.length === 0) return out;
      // LEFT JOIN: a package with history_at set but no publishes is known, with no rows.
      const { rows } = await pool.query<Partial<PublishRecord> & { pkg: string }>(
        `SELECT k.name AS pkg, p.version, p.published_at, p.publisher, p.trusted, p.provenance, p.install_script
           FROM packages k
           LEFT JOIN publishes p ON p.name = k.name
          WHERE k.name = ANY($1::text[]) AND k.history_at IS NOT NULL
          ORDER BY k.name, p.published_at, p.version`,
        [names],
      );
      for (const r of rows) {
        const list = out.get(r.pkg) ?? [];
        out.set(r.pkg, list);
        if (r.version === undefined || r.version === null) continue;
        list.push({
          name: r.pkg,
          version: r.version,
          publishedAt: r.published_at!.toISOString(),
          publisher: r.publisher ?? null,
          trusted: r.trusted!,
          provenance: r.provenance!,
          installScript: r.install_script!,
        });
      }
      return out;
    },

    async saveHistory(name, rows) {
      const client = await pool.connect();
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
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },

    async markUnavailable(name) {
      await pool.query(
        `INSERT INTO packages (name, unavailable) VALUES ($1, true)
         ON CONFLICT (name) DO UPDATE SET unavailable = true`,
        [name],
      );
    },

    async trend() {
      const { rows } = await pool.query<{ week: Date; total: string; trusted: string }>(
        'SELECT week, total, trusted FROM trusted_weekly ORDER BY week',
      );
      return rows.map((r) => ({ week: r.week.toISOString(), total: Number(r.total), trusted: Number(r.trusted) }));
    },

    close: () => pool.end(),
  };
}

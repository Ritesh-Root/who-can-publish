-- who-can-publish history layer. Needs TimescaleDB 2.13+ (Tiger Cloud). Safe to re-run.

CREATE TABLE IF NOT EXISTS packages (
  name        text PRIMARY KEY,
  history_at  timestamptz,
  unavailable boolean NOT NULL DEFAULT false,
  unavailable_at timestamptz
);

-- Databases built from the first schema lack this column; keeps the file safe to re-run.
ALTER TABLE packages ADD COLUMN IF NOT EXISTS unavailable_at timestamptz;

-- Publisher account names only. Never store maintainer emails or raw packuments.
CREATE TABLE IF NOT EXISTS publishes (
  name           text        NOT NULL,
  version        text        NOT NULL,
  published_at   timestamptz NOT NULL,
  publisher      text,
  trusted        boolean     NOT NULL,
  provenance     boolean     NOT NULL,
  install_script boolean     NOT NULL,
  PRIMARY KEY (name, version, published_at)
);

SELECT create_hypertable('publishes', by_range('published_at', INTERVAL '1 year'), if_not_exists => true);

-- Serves the "earlier rows of this name" lookups behind store.historyFacts as a range scan.
CREATE INDEX IF NOT EXISTS publishes_name_time ON publishes (name, published_at);

CREATE MATERIALIZED VIEW IF NOT EXISTS trusted_weekly
WITH (timescaledb.continuous) AS
SELECT
  time_bucket('7 days', published_at) AS week,
  count(*) AS total,
  count(*) FILTER (WHERE trusted) AS trusted
FROM publishes
GROUP BY week
WITH NO DATA;

SELECT add_continuous_aggregate_policy(
  'trusted_weekly',
  start_offset => INTERVAL '3 years',
  end_offset => INTERVAL '1 hour',
  schedule_interval => INTERVAL '1 hour',
  if_not_exists => true
);

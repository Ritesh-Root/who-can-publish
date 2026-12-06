#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { registryFacts } from '../core/facts.ts';
import { userAgent } from '../core/user-agent.ts';
import { createHandler } from './app.ts';
import { createBackfill } from './backfill.ts';
import { cachedFacts } from './facts-cache.ts';
import { pgStore } from './store.ts';

// Messages are fixed: the environment holds credentials and host names that must never be printed.
function die(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) die(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

/** Project root (holds package.json, web/ and dist/) and version, found from src/server/ or dist/src/server/. */
async function projectInfo(): Promise<{ root: string; version: string }> {
  for (const rel of ['../../', '../../../']) {
    try {
      const dir = new URL(rel, import.meta.url);
      const pkg = JSON.parse(await readFile(new URL('package.json', dir), 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg.name === 'who-can-publish' && typeof pkg.version === 'string') return { root: fileURLToPath(dir), version: pkg.version };
    } catch {
      // try the next candidate
    }
  }
  return die('cannot locate the project root');
}

const databaseUrl = process.env.DATABASE_URL;
const allowedHosts = (process.env.ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter((h) => h !== '');
if (!databaseUrl || allowedHosts.length === 0) die('DATABASE_URL and ALLOWED_HOSTS are required');
const port = intFromEnv('PORT', 8787, 1, 65535);
const concurrency = intFromEnv('BACKFILL_CONCURRENCY', 1, 1, 4);

const { root, version } = await projectInfo();
const agent = userAgent(version);

let store: ReturnType<typeof pgStore>;
try {
  store = pgStore(databaseUrl);
} catch {
  die('DATABASE_URL is not usable'); // the store's own message is safe, but keep one fixed line here
}

// At most 16 registry requests at once, server-wide: backfill gets `concurrency`, the report path gets the rest.
const backfill = createBackfill({ store, userAgent: agent, concurrency });
const facts = cachedFacts(registryFacts({ userAgent: agent }), { concurrency: 16 - concurrency });

const server = createServer(createHandler({ store, backfill, facts, allowedHosts, staticRoot: root }));
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`listening on 127.0.0.1:${port}\n`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => void store.close().catch(() => {}).finally(() => process.exit(0)));
    server.closeAllConnections();
  });
}

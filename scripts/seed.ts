// Seeds the history database from the dependency trees of popular app templates:
// `node --env-file=.env scripts/seed.ts`. Prints counts only.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseLockfile } from '../src/core/lockfile.ts';
import { userAgent } from '../src/core/user-agent.ts';
import { createBackfill } from '../src/server/backfill.ts';
import { pgStore } from '../src/server/store.ts';

const run_: Run = promisify(execFile);

export const TEMPLATES: string[][] = [
  ['next', 'react', 'react-dom'],
  ['vite', '@vitejs/plugin-react', 'react', 'react-dom'],
  ['astro'],
  ['nuxt'],
  ['@sveltejs/kit', 'svelte', 'vite'],
  ['react-router', '@react-router/dev'],
  ['@angular/core', '@angular/cli'],
  ['@nestjs/core', '@nestjs/common'],
  ['express'],
  ['electron'],
];

// The backfill queue holds 10,000 names and drops the rest, so feed it in slices.
const SLICE = 1000;

export type SeedDeps = {
  templates: string[][];
  lockfileFor(deps: string[]): Promise<string>;
  backfill: { enqueue(names: string[]): void; idle(): Promise<void> };
  /** How many of these names have history stored now. */
  saved(names: string[]): Promise<number>;
  refresh(): Promise<void>;
  log(line: string): void;
};

export async function runSeed(deps: SeedDeps): Promise<{ templates: number; failed: number; enqueued: number; saved: number | null }> {
  const names = new Set<string>();
  let failed = 0;
  for (const template of deps.templates) {
    try {
      const parsed = parseLockfile(await deps.lockfileFor(template));
      // Packages from another registry are skipped by the parser; a partial tree would look like success.
      if (parsed.skipped.nonRegistry > 0) throw new Error('non-registry packages');
      for (const p of parsed.packages) names.add(p.name);
    } catch {
      failed++; // npm stderr and parse errors can name packages, so only the count survives
    }
  }
  const all = [...names];
  const total = deps.templates.length;
  if (failed === total) {
    deps.log(`templates ${total}, failed ${failed}, enqueued 0, saved 0`);
    throw new Error('all templates failed');
  }

  for (let i = 0; i < all.length; i += SLICE) {
    deps.backfill.enqueue(all.slice(i, i + SLICE));
    await deps.backfill.idle();
  }
  // Refresh first: it is the step that matters. The backfill does not retry 429s, 5xx or timeouts, so then
  // count what actually landed; a failed count only leaves that number unknown.
  let refreshError: unknown;
  let refreshFailed = false;
  try {
    await deps.refresh();
  } catch (err) {
    refreshFailed = true;
    refreshError = err;
  }
  let saved: number | null = null;
  try {
    saved = await deps.saved(all);
  } catch {
    // the error text can carry connection details; only the count's absence is reported
  }
  deps.log(`templates ${total}, failed ${failed}, enqueued ${all.length}, saved ${saved ?? 'unknown'}`);
  if (refreshFailed) throw refreshError;
  return { templates: total, failed, enqueued: all.length, saved };
}

type Run = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeout: number; maxBuffer: number },
) => Promise<unknown>;

const REGISTRY = 'https://registry.npmjs.org/';

/**
 * Resolves the full dependency tree with npm, without installing or running any package script.
 * npm gets an empty config and a minimal env: the operator's ~/.npmrc (scoped registries, tokens) and
 * everything in .env (DATABASE_URL) stay out of it. The user and global configs are two separate empty
 * files because npm refuses to load the same file as both, and neither is named .npmrc (the cwd's project config).
 */
export async function npmLockfile(deps: string[], run: Run = run_): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wcp-seed-'));
  try {
    const userRc = join(dir, 'user.npmrc');
    const globalRc = join(dir, 'global.npmrc');
    await writeFile(userRc, '');
    await writeFile(globalRc, '');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'seed-template', version: '1.0.0', private: true }));
    const env: Record<string, string> = { HOME: dir, npm_config_cache: join(dir, 'cache') };
    if (process.env.PATH) env.PATH = process.env.PATH;
    await run(
      'npm',
      ['i', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', `--userconfig=${userRc}`, `--globalconfig=${globalRc}`, `--registry=${REGISTRY}`, ...deps],
      { cwd: dir, env, timeout: 300_000, maxBuffer: 10 * 1024 * 1024 },
    );
    return await readFile(join(dir, 'package-lock.json'), 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Messages are fixed: the environment holds credentials that must never be printed.
function die(message: string, code: number): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

if (import.meta.main) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) die('DATABASE_URL is required', 2);
  let store: ReturnType<typeof pgStore>;
  try {
    store = pgStore(databaseUrl);
  } catch {
    die('DATABASE_URL is not usable', 2);
  }
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    const backfill = createBackfill({ store, userAgent: userAgent(pkg.version), concurrency: 2 });
    await runSeed({
      templates: TEMPLATES,
      lockfileFor: (deps) => npmLockfile(deps),
      backfill,
      saved: (names) => store.countSaved(names),
      refresh: () => store.refreshTrend(),
      log: (line) => process.stdout.write(`${line}\n`),
    });
    await store.close().catch(() => {});
  } catch {
    await store.close().catch(() => {});
    die('seed failed', 1);
  }
}

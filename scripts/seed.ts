// Seeds the history database from the dependency trees of popular app templates:
// `node --env-file=.env scripts/seed.ts`. Prints counts only.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseLockfile } from '../src/core/lockfile.ts';
import { createBackfill } from '../src/server/backfill.ts';
import { pgStore } from '../src/server/store.ts';

const run = promisify(execFile);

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
  refresh(): Promise<void>;
  log(line: string): void;
};

export async function runSeed(deps: SeedDeps): Promise<{ templates: number; failed: number; names: number }> {
  const names = new Set<string>();
  let failed = 0;
  for (const template of deps.templates) {
    try {
      for (const p of parseLockfile(await deps.lockfileFor(template)).packages) names.add(p.name);
    } catch {
      failed++; // npm stderr and parse errors can name packages, so only the count survives
    }
  }
  const result = { templates: deps.templates.length, failed, names: names.size };
  deps.log(`templates ${result.templates}, failed ${failed}, packages ${names.size}`);
  if (failed === deps.templates.length) throw new Error('all templates failed');

  const all = [...names];
  for (let i = 0; i < all.length; i += SLICE) {
    deps.backfill.enqueue(all.slice(i, i + SLICE));
    await deps.backfill.idle();
  }
  await deps.refresh();
  return result;
}

/** Resolves the full dependency tree with npm, without installing or running any package script. */
async function npmLockfile(deps: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wcp-seed-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'seed-template', version: '1.0.0', private: true }));
    await run('npm', ['i', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', ...deps], {
      cwd: dir,
      timeout: 300_000,
      maxBuffer: 10 * 1024 * 1024,
    });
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
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const userAgent = `who-can-publish/${pkg.version} (+https://github.com/OWNER/who-can-publish)`;
  const backfill = createBackfill({ store, userAgent, concurrency: 2 });
  try {
    await runSeed({
      templates: TEMPLATES,
      lockfileFor: npmLockfile,
      backfill,
      refresh: () => store.refreshTrend(),
      log: (line) => process.stdout.write(`${line}\n`),
    });
    await store.close().catch(() => {});
  } catch {
    await store.close().catch(() => {});
    die('seed failed', 1);
  }
}

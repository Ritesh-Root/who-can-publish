#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { registryFacts } from '../core/facts.ts';
import type { Facts } from '../core/facts.ts';
import { LockfileError, parseLockfile } from '../core/lockfile.ts';
import { mapPool } from '../core/pool.ts';
import { userAgent } from '../core/user-agent.ts';
import { buildReport } from '../core/report.ts';
import type { VersionFacts } from '../core/types.ts';
import { formatReport } from './format.ts';

const MAX_LOCKFILE_BYTES = 10 * 1024 * 1024;
const CONCURRENCY = 16;
const DEFAULT_LOCKFILE = 'package-lock.json';

const USAGE = `Usage: who-can-publish [path] [--json]

Counts the npm accounts that can publish code into your app, from an npm lockfile
(package-lock.json, lockfileVersion 2 or 3). Reads the lockfile and asks the public npm registry.

  path      lockfile to read (default: ${DEFAULT_LOCKFILE})
  --json    print the full report as JSON
  --help    show this help

Exit codes: 0 ok, 2 bad input (missing file, too large, unsupported lockfile), 1 unexpected error.
`;

export type Io = {
  readFile(p: string): Promise<string>;
  stdout(s: string): void;
  stderr(s: string): void;
  facts: Facts;
  isTTY: boolean;
};

class UserError extends Error {}

/** Reads a lockfile, refusing files over 10 MB before any bytes are loaded. */
export async function readLockfile(path: string): Promise<string> {
  if ((await stat(path)).size > MAX_LOCKFILE_BYTES) throw new UserError('lockfile is larger than 10 MB');
  return readFile(path, 'utf8');
}

/** Version from package.json, found relative to this module (src/cli/ from source, dist/src/cli/ once built). */
export async function packageVersion(): Promise<string> {
  for (const rel of ['../../package.json', '../../../package.json']) {
    try {
      const pkg = JSON.parse(await readFile(new URL(rel, import.meta.url), 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg.name === 'who-can-publish' && typeof pkg.version === 'string') return pkg.version;
    } catch {
      // try the next candidate
    }
  }
  return '0.0.0';
}

export async function run(argv: string[], io: Io): Promise<number> {
  let values: { json?: boolean; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
    }));
  } catch (e) {
    io.stderr(`${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  if (positionals.length > 1) {
    io.stderr(`expected at most one lockfile path\n\n${USAGE}`);
    return 2;
  }
  const path = positionals[0] ?? DEFAULT_LOCKFILE;

  try {
    // A directory argument means <dir>/package-lock.json.
    const read = async (p: string): Promise<string> => {
      try {
        return await io.readFile(p);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') throw new UserError(`lockfile not found: ${p}`);
        if (code === 'EACCES' || code === 'EPERM') throw new UserError(`cannot read ${p}: permission denied`);
        throw e;
      }
    };
    let text: string;
    try {
      text = await read(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EISDIR') throw e;
      text = await read(join(path, DEFAULT_LOCKFILE));
    }
    if (text.length > MAX_LOCKFILE_BYTES || Buffer.byteLength(text) > MAX_LOCKFILE_BYTES) {
      throw new UserError('lockfile is larger than 10 MB');
    }
    const parsed = parseLockfile(text);

    const versionKeys = parsed.packages;
    const names = [...new Set(parsed.packages.map((p) => p.name))];
    if (!values.json) io.stderr(`Checking ${versionKeys.length} package versions on the npm registry...\n`);
    const versionResults = await mapPool(versionKeys, CONCURRENCY, (p) => io.facts.version(p.name, p.version));
    const collabResults = await mapPool(names, CONCURRENCY, (n) => io.facts.collaborators(n));
    const versions = new Map<string, VersionFacts | 'not-found' | 'failed'>(
      versionKeys.map((p, i) => [`${p.name}@${p.version}`, versionResults[i] as VersionFacts | 'not-found' | 'failed']),
    );
    const collaborators = new Map(names.map((n, i) => [n, collabResults[i] as string[] | 'not-found' | 'failed']));

    const report = buildReport({ parsed, versions, collaborators, history: { status: 'unavailable' } });
    if (values.json) {
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      io.stdout(formatReport(report, { color: io.isTTY && !process.env.NO_COLOR }));
    }
    return 0;
  } catch (e) {
    if (e instanceof UserError || e instanceof LockfileError) {
      io.stderr(`${e.message}\n`);
      return 2;
    }
    io.stderr(`unexpected error: ${(e as Error).message}\n`);
    return 1;
  }
}

async function main(): Promise<void> {
  const version = await packageVersion();
  const code = await run(process.argv.slice(2), {
    readFile: readLockfile,
    stdout: (s) => void process.stdout.write(s),
    stderr: (s) => void process.stderr.write(s),
    facts: registryFacts({ userAgent: userAgent(version) }),
    isTTY: process.stdout.isTTY === true,
  });
  process.exitCode = code;
}

// Run only as the entry point (also through the npm bin symlink), never when imported by tests.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await main();
}

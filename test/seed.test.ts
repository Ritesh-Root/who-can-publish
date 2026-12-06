import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { npmLockfile, runSeed, TEMPLATES, type SeedDeps } from '../scripts/seed.ts';

const lock = (names: string[], resolvedHost = 'registry.npmjs.org') =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'x', version: '1.0.0' },
      ...Object.fromEntries(
        names.map((n) => [
          `node_modules/${n}`,
          { version: '1.0.0', resolved: `https://${resolvedHost}/${n}/-/${n}-1.0.0.tgz`, integrity: 'sha512-AAAA' },
        ]),
      ),
    },
  });

function harness(lockfileFor: (deps: string[]) => Promise<string>, templates: string[][] = [['alpha', 'beta'], ['beta', 'gamma'], ['delta']]) {
  const events: string[] = [];
  const enqueued: string[] = [];
  const lines: string[] = [];
  const deps: SeedDeps = {
    templates,
    lockfileFor,
    backfill: {
      enqueue(names: string[]) {
        events.push('enqueue');
        enqueued.push(...names);
      },
      async idle() {
        await new Promise((r) => setTimeout(r, 5));
        events.push('idle');
      },
    },
    async saved(names: string[]) {
      events.push('saved');
      return names.length - 1; // pretend one name never got history
    },
    async refresh() {
      events.push('refresh');
    },
    log: (line: string) => void lines.push(line),
  };
  return { deps, events, enqueued, lines };
}

const byDeps: Record<string, string[]> = { alpha: ['alpha', 'beta'], beta: ['beta', 'gamma'], delta: ['delta'] };
const okLock = async (d: string[]) => lock(byDeps[d[0]!]!);

test('names shared by two templates are enqueued once each', async () => {
  const h = harness(okLock);
  const result = await runSeed(h.deps);
  assert.deepEqual([...h.enqueued].sort(), ['alpha', 'beta', 'delta', 'gamma']);
  assert.deepEqual(result, { templates: 3, failed: 0, enqueued: 4, saved: 3 });
});

test('refresh runs once, only after idle resolves', async () => {
  const h = harness(okLock);
  await runSeed(h.deps);
  assert.equal(h.events.filter((e) => e === 'refresh').length, 1);
  assert.ok(h.events.indexOf('idle') < h.events.indexOf('refresh'));
  assert.ok(h.events.lastIndexOf('enqueue') < h.events.indexOf('idle'));
});

test('a failing template is counted and the others still enqueue', async () => {
  const h = harness(async (d) => {
    if (d[0] === 'beta') throw new Error('npm exploded: secret-package-name');
    return lock(byDeps[d[0]!]!);
  });
  const result = await runSeed(h.deps);
  assert.deepEqual(result, { templates: 3, failed: 1, enqueued: 3, saved: 2 });
  assert.deepEqual([...h.enqueued].sort(), ['alpha', 'beta', 'delta']);
  assert.ok(h.events.includes('refresh'));
});

test('an unparseable lockfile counts as a failed template', async () => {
  const h = harness(async (d) => (d[0] === 'delta' ? 'not json' : lock(byDeps[d[0]!]!)));
  const result = await runSeed(h.deps);
  assert.equal(result.failed, 1);
});

test('every template failing rejects and does not refresh', async () => {
  const h = harness(async () => {
    throw new Error('offline');
  });
  await assert.rejects(runSeed(h.deps), /all templates failed/);
  assert.ok(!h.events.includes('refresh'));
});

test('a refresh failure rejects', async () => {
  const h = harness(okLock);
  h.deps.refresh = async () => {
    throw new Error('db down');
  };
  await assert.rejects(runSeed(h.deps), /db down/);
});

test('log lines carry counts only, never package names or error text', async () => {
  const h = harness(async (d) => {
    if (d[0] === 'beta') throw new Error('npm ERR! secret-package-name');
    return lock(byDeps[d[0]!]!);
  });
  await runSeed(h.deps);
  const out = h.lines.join('\n');
  for (const n of ['alpha', 'beta', 'gamma', 'delta', 'secret-package-name', 'ERR']) assert.ok(!out.includes(n), n);
  assert.match(out, /templates 3, failed 1, enqueued 3, saved 2/);
});

test('the built-in templates are the ten dep sets from the brief', () => {
  assert.deepEqual(TEMPLATES, [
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
  ]);
});

test('a template whose lockfile has non-registry packages is counted as failed', async () => {
  const h = harness(async (d) => (d[0] === 'delta' ? lock(['delta'], 'corp.example') : lock(byDeps[d[0]!]!)));
  const result = await runSeed(h.deps);
  assert.equal(result.failed, 1);
  assert.ok(!h.enqueued.includes('delta'));
});

test('more than one slice: every slice is followed by idle and no name is dropped', async () => {
  const many = Array.from({ length: 2500 }, (_, i) => `pkg-${i}`);
  const h = harness(async () => lock(many), [['big']]);
  const result = await runSeed(h.deps);
  assert.equal(new Set(h.enqueued).size, 2500);
  assert.equal(h.enqueued.length, 2500);
  assert.deepEqual(h.events.filter((e) => e === 'enqueue' || e === 'idle'), ['enqueue', 'idle', 'enqueue', 'idle', 'enqueue', 'idle']);
  assert.equal(result.enqueued, 2500);
  assert.ok(h.events.indexOf('refresh') > h.events.lastIndexOf('idle'));
});

test('C-M2: refresh runs first, then saved is counted, both after the final idle', async () => {
  const h = harness(okLock);
  await runSeed(h.deps);
  assert.ok(h.events.lastIndexOf('idle') < h.events.indexOf('refresh'));
  assert.ok(h.events.indexOf('refresh') < h.events.indexOf('saved'));
});

test('C-M2: a failed count does not hide a successful refresh: known counts are logged and the seed resolves', async () => {
  const h = harness(okLock);
  h.deps.saved = async () => {
    throw new Error('count timed out: secret-host');
  };
  const result = await runSeed(h.deps);
  assert.deepEqual(result, { templates: 3, failed: 0, enqueued: 4, saved: null });
  assert.ok(h.events.includes('refresh'));
  const out = h.lines.join('\n');
  assert.match(out, /templates 3, failed 0, enqueued 4, saved unknown/);
  assert.ok(!out.includes('secret-host'));
});

test('C-M2: when the refresh fails the count is still logged and the seed rejects', async () => {
  const h = harness(okLock);
  h.deps.refresh = async () => {
    throw new Error('db down');
  };
  await assert.rejects(runSeed(h.deps), /db down/);
  assert.match(h.lines.join('\n'), /enqueued 4, saved 3/);
});

test('npmLockfile: pinned argv, no shell, minimal env, temp dir removed', async () => {
  process.env.DATABASE_URL = 'postgres://u:secret@h/d';
  process.env.npm_config_registry = 'https://corp.example/';
  const calls: { cmd: string; args: string[]; opts: { cwd: string; env: Record<string, string>; shell?: unknown } }[] = [];
  const run = async (cmd: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => {
    calls.push({ cmd, args, opts });
    assert.equal((await readFile(join(opts.cwd, 'user.npmrc'), 'utf8')), '');
    assert.equal((await readFile(join(opts.cwd, 'global.npmrc'), 'utf8')), '');
    await assert.rejects(access(join(opts.cwd, '.npmrc')), /ENOENT/);
    await writeFile(join(opts.cwd, 'package-lock.json'), '{"lockfileVersion":3}');
    return {};
  };
  try {
    const text = await npmLockfile(['next', 'react'], run);
    assert.equal(text, '{"lockfileVersion":3}');
  } finally {
    delete process.env.DATABASE_URL;
    delete process.env.npm_config_registry;
  }
  const { cmd, args, opts } = calls[0]!;
  const userRc = join(opts.cwd, 'user.npmrc');
  const globalRc = join(opts.cwd, 'global.npmrc');
  assert.notEqual(
    args.find((a) => a.startsWith('--userconfig='))!.slice('--userconfig='.length),
    args.find((a) => a.startsWith('--globalconfig='))!.slice('--globalconfig='.length),
  );
  assert.equal(cmd, 'npm');
  assert.deepEqual(args, [
    'i', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
    `--userconfig=${userRc}`, `--globalconfig=${globalRc}`, '--registry=https://registry.npmjs.org/',
    'next', 'react',
  ]);
  assert.ok(opts.cwd.startsWith(join(tmpdir(), 'wcp-seed-')));
  assert.equal(opts.shell, undefined);
  assert.deepEqual(Object.keys(opts.env).sort(), ['HOME', 'PATH', 'npm_config_cache']);
  assert.equal(opts.env.HOME, opts.cwd);
  assert.ok(opts.env.npm_config_cache!.startsWith(opts.cwd));
  await assert.rejects(access(opts.cwd), /ENOENT/);
});

test('npmLockfile: the temp dir is removed when npm fails', async () => {
  let cwd = '';
  await assert.rejects(
    npmLockfile(['x'], async (_c, _a, o) => {
      cwd = o.cwd;
      throw new Error('npm failed');
    }),
    /npm failed/,
  );
  await assert.rejects(access(cwd), /ENOENT/);
});

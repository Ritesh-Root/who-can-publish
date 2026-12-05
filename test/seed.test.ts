import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSeed, TEMPLATES } from '../scripts/seed.ts';

const lock = (names: string[]) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'x', version: '1.0.0' },
      ...Object.fromEntries(
        names.map((n) => [
          `node_modules/${n}`,
          { version: '1.0.0', resolved: `https://registry.npmjs.org/${n}/-/${n}-1.0.0.tgz`, integrity: 'sha512-AAAA' },
        ]),
      ),
    },
  });

function harness(lockfileFor: (deps: string[]) => Promise<string>) {
  const events: string[] = [];
  const enqueued: string[] = [];
  const lines: string[] = [];
  const deps = {
    templates: [['alpha', 'beta'], ['beta', 'gamma'], ['delta']],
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
  assert.deepEqual(result, { templates: 3, failed: 0, names: 4 });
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
  assert.deepEqual(result, { templates: 3, failed: 1, names: 3 });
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
  assert.match(out, /templates 3, failed 1, packages 3/);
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

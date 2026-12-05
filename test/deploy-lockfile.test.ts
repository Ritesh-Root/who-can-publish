import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../deploy/check-lockfile.mjs', import.meta.url));
const realLock = fileURLToPath(new URL('../package-lock.json', import.meta.url));

const good = { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-abc' };

function check(file: string) {
  return spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
}

function withLock(packages: unknown, fn: (file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'wcp-lock-'));
  try {
    const file = join(dir, 'package-lock.json');
    writeFileSync(file, JSON.stringify({ lockfileVersion: 3, packages }));
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the repo package-lock.json passes the deploy lockfile check', () => {
  const r = check(realLock);
  assert.equal(r.status, 0, r.stderr);
});

test('a registry-only lockfile passes, the root entry needs no resolved', () => {
  withLock({ '': { name: 'x' }, 'node_modules/a': good }, (f) => assert.equal(check(f).status, 0));
});

for (const [label, entry] of [
  ['git+ssh resolved', { resolved: 'git+ssh://git@github.com/x/y.git#abc', integrity: 'sha512-abc' }],
  ['file: resolved', { resolved: 'file:../local', integrity: 'sha512-abc' }],
  ['plain http registry', { resolved: 'http://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-abc' }],
  ['look-alike registry host', { resolved: 'https://registry.npmjs.org.evil.example/a.tgz', integrity: 'sha512-abc' }],
  ['missing integrity', { resolved: good.resolved }],
  ['missing resolved', { integrity: 'sha512-abc' }],
  ['link: true', { ...good, link: true }],
] as const) {
  test(`lockfile check fails on ${label}`, () => {
    withLock({ '': {}, 'node_modules/a': good, 'node_modules/bad': entry }, (f) => {
      const r = check(f);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /node_modules\/bad/);
    });
  });
}

test('lockfile check fails without a packages object or with an unreadable file', () => {
  withLock(undefined, (f) => assert.equal(check(f).status, 1));
  assert.equal(check('/nonexistent/package-lock.json').status, 1);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseLockfile, LockfileError } from '../src/core/lockfile.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('basic v3 lists registry packages with no skips', () => {
  const parsed = parseLockfile(fixture('lock-v3-basic.json'));
  assert.deepEqual(parsed.packages, [
    { name: 'react', version: '19.3.1', hasInstallScript: false },
    { name: 'react-dom', version: '19.3.1', hasInstallScript: false },
    { name: 'scheduler', version: '0.28.0', hasInstallScript: false },
  ]);
  assert.deepEqual(parsed.skipped, { nonRegistry: 0, bundled: 0, invalid: 0 });
  assert.equal(parsed.mismatched, 0);
});

test('monorepo: alias, skips, install script and duplicate handling', () => {
  const parsed = parseLockfile(fixture('lock-v3-monorepo.json'));
  assert.deepEqual(parsed.packages, [
    { name: 'real-pkg', version: '2.0.0', hasInstallScript: false },
    { name: 'native-addon', version: '3.1.0', hasInstallScript: true },
    { name: '@scope/inner', version: '0.2.0-beta.1', hasInstallScript: false },
    { name: 'shared-dep', version: '1.0.0', hasInstallScript: false },
  ]);
  assert.deepEqual(parsed.skipped, { nonRegistry: 3, bundled: 1, invalid: 0 });
  assert.equal(parsed.mismatched, 0);
});

test('entries with a bad name or version count as invalid', () => {
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/ok': { version: '1.0.0', resolved: 'https://registry.npmjs.org/ok/-/ok-1.0.0.tgz' },
      'node_modules/evil': { name: '../evil', version: '1.0.0', resolved: 'https://registry.npmjs.org/x' },
      'node_modules/badver': { version: '^1.0.0' },
      'node_modules/novers': {},
      'node_modules/notobject': null,
    },
  };
  const parsed = parseLockfile(JSON.stringify(lock));
  assert.deepEqual(parsed.packages, [{ name: 'ok', version: '1.0.0', hasInstallScript: false }]);
  assert.deepEqual(parsed.skipped, { nonRegistry: 0, bundled: 0, invalid: 4 });
});

test('workspace sources outside node_modules are ignored and never counted', () => {
  const lock = { lockfileVersion: 3, packages: { '': {}, 'packages/x': { name: 'x', version: '1.0.0' }, 'apps/web/node_modules/y': { version: '2.0.0' } } };
  const parsed = parseLockfile(JSON.stringify(lock));
  assert.deepEqual(parsed.packages, [{ name: 'y', version: '2.0.0', hasInstallScript: false }]);
  assert.deepEqual(parsed.skipped, { nonRegistry: 0, bundled: 0, invalid: 0 });
});

test('node_modules entry with no resolved is a registry package', () => {
  const lock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/left-pad': { version: '1.3.0' }, 'node_modules/@s/p': { version: '1.0.0', hasInstallScript: true } } };
  const parsed = parseLockfile(JSON.stringify(lock));
  assert.deepEqual(parsed.packages, [
    { name: 'left-pad', version: '1.3.0', hasInstallScript: false },
    { name: '@s/p', version: '1.0.0', hasInstallScript: true },
  ]);
  assert.deepEqual(parsed.skipped, { nonRegistry: 0, bundled: 0, invalid: 0 });
});

test('lockfile v1 is rejected with a clear message', () => {
  assert.throws(() => parseLockfile(fixture('lock-v1.json')), (e: unknown) => {
    assert.ok(e instanceof LockfileError);
    assert.match(e.message, /lockfile v1 is not supported/);
    return true;
  });
});

test('invalid JSON is rejected', () => {
  assert.throws(() => parseLockfile('{'), (e: unknown) => e instanceof LockfileError && /not valid JSON/.test(e.message));
});

test('other lockfileVersions and non-lockfile JSON are rejected', () => {
  for (const text of ['null', '[]', '{}', '{"lockfileVersion":4,"packages":{}}', '{"lockfileVersion":3}', '{"lockfileVersion":3,"packages":[]}']) {
    assert.throws(() => parseLockfile(text), LockfileError, text);
  }
});

test('lockfile with only the root entry has no packages', () => {
  const parsed = parseLockfile('{"lockfileVersion":3,"packages":{"":{}}}');
  assert.deepEqual(parsed.packages, []);
  assert.deepEqual(parsed.skipped, { nonRegistry: 0, bundled: 0, invalid: 0 });
});

const REG = 'https://registry.npmjs.org';
const parseOne = (path: string, entry: Record<string, unknown>) =>
  parseLockfile(JSON.stringify({ lockfileVersion: 3, packages: { '': {}, [path]: entry } }));

test('resolved tarball decides identity; a different claimed name is a mismatch', () => {
  const parsed = parseOne('node_modules/react', { name: 'react', version: '19.0.0', resolved: `${REG}/evil-pkg/-/evil-pkg-1.0.0.tgz` });
  assert.deepEqual(parsed.packages, [{ name: 'evil-pkg', version: '1.0.0', hasInstallScript: false }]);
  assert.equal(parsed.mismatched, 1);
});

test('a different claimed version is a mismatch', () => {
  const parsed = parseOne('node_modules/react', { version: '19.0.0', resolved: `${REG}/react/-/react-18.0.0.tgz` });
  assert.deepEqual(parsed.packages, [{ name: 'react', version: '18.0.0', hasInstallScript: false }]);
  assert.equal(parsed.mismatched, 1);
});

test('npm: alias whose name matches the tarball is not a mismatch', () => {
  const parsed = parseOne('node_modules/foo', { name: 'real-pkg', version: '2.0.0', resolved: `${REG}/real-pkg/-/real-pkg-2.0.0.tgz` });
  assert.deepEqual(parsed.packages, [{ name: 'real-pkg', version: '2.0.0', hasInstallScript: false }]);
  assert.equal(parsed.mismatched, 0);
});

test('lookalike registry host counts as nonRegistry', () => {
  for (const host of ['https://registry.npmjs.org.evil.com', 'http://registry.npmjs.org', 'https://registry.npmjs.org:8443']) {
    const parsed = parseOne('node_modules/x', { version: '1.0.0', resolved: `${host}/x/-/x-1.0.0.tgz` });
    assert.deepEqual(parsed.packages, [], host);
    assert.deepEqual(parsed.skipped, { nonRegistry: 1, bundled: 0, invalid: 0 }, host);
  }
});

test('tarball basename that differs from the name is invalid', () => {
  const parsed = parseOne('node_modules/x', { version: '1.0.0', resolved: `${REG}/x/-/y-1.0.0.tgz` });
  assert.deepEqual(parsed.packages, []);
  assert.deepEqual(parsed.skipped, { nonRegistry: 0, bundled: 0, invalid: 1 });
});

test('malformed resolved URLs and tarball paths are invalid', () => {
  for (const resolved of ['not a url', 12, `${REG}/x/-/x-1.0.0.zip`, `${REG}/x/x-1.0.0.tgz`, `${REG}/x/-/x-^1.0.0.tgz`, `${REG}/.x/-/.x-1.0.0.tgz`, `${REG}/x/-/a/x-1.0.0.tgz`, `${REG}/@a/b/c/-/c-1.0.0.tgz`]) {
    const parsed = parseOne('node_modules/x', { version: '1.0.0', resolved });
    assert.deepEqual(parsed.packages, [], String(resolved));
    assert.equal(parsed.skipped.invalid, 1, String(resolved));
  }
});

test('C-M7: a legacy name with capitals resolves like any other', () => {
  const parsed = parseOne('node_modules/JSONStream', { version: '1.3.5', resolved: `${REG}/JSONStream/-/JSONStream-1.3.5.tgz` });
  assert.deepEqual(parsed.packages, [{ name: 'JSONStream', version: '1.3.5', hasInstallScript: false }]);
});

test('scoped tarball URLs parse with a slash or %2f in the first segment', () => {
  for (const first of ['@babel/core', '@babel%2fcore', '@babel%2Fcore']) {
    const parsed = parseOne('node_modules/@babel/core', { version: '7.0.0', resolved: `${REG}/${first}/-/core-7.0.0.tgz` });
    assert.deepEqual(parsed.packages, [{ name: '@babel/core', version: '7.0.0', hasInstallScript: false }], first);
    assert.equal(parsed.mismatched, 0, first);
  }
});

test('mismatched entries still dedupe on the tarball identity', () => {
  const lock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { name: 'a', version: '1.0.0', resolved: `${REG}/z/-/z-1.0.0.tgz` }, 'node_modules/z': { version: '1.0.0', resolved: `${REG}/z/-/z-1.0.0.tgz` } } };
  const parsed = parseLockfile(JSON.stringify(lock));
  assert.deepEqual(parsed.packages, [{ name: 'z', version: '1.0.0', hasInstallScript: false }]);
  assert.equal(parsed.mismatched, 1);
});

test('S-L4: kept entries without `resolved` are counted as unresolved; resolved ones are not', () => {
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/with': { version: '1.0.0', resolved: 'https://registry.npmjs.org/with/-/with-1.0.0.tgz' },
      'node_modules/without': { version: '1.0.0' },
      'node_modules/@s/without': { version: '2.0.0' },
      'node_modules/dup': { version: '1.0.0' },
      'node_modules/a/node_modules/dup': { version: '1.0.0' }, // deduped, so counted once
      'node_modules/bad': { version: '^1' }, // invalid, not kept, not counted
    },
  };
  const parsed = parseLockfile(JSON.stringify(lock));
  assert.deepEqual(parsed.packages.map((p) => p.name), ['with', 'without', '@s/without', 'dup']);
  assert.equal(parsed.unresolved, 3);
  assert.equal(parseLockfile(fixture('lock-v3-basic.json')).unresolved, 0);
});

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
});

test('entries with a bad name or version count as invalid', () => {
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': {},
      'node_modules/ok': { version: '1.0.0', resolved: 'https://registry.npmjs.org/ok/-/ok-1.0.0.tgz' },
      'node_modules/evil': { name: '../evil', version: '1.0.0', resolved: 'https://registry.npmjs.org/x' },
      'node_modules/badver': { version: '^1.0.0', resolved: 'https://registry.npmjs.org/badver/-/badver-1.0.0.tgz' },
      'node_modules/novers': { resolved: 'https://registry.npmjs.org/novers/-/novers-1.0.0.tgz' },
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

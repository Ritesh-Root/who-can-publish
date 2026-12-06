import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('C-M4: the published package ships only the CLI and core', () => {
  const pkg = JSON.parse(read('package.json')) as { files: string[]; bin: Record<string, string>; dependencies?: unknown };
  assert.deepEqual(pkg.files, ['dist/src/cli', 'dist/src/core']);
  assert.ok(pkg.files.some((f) => pkg.bin['who-can-publish']!.startsWith(`${f}/`)));
  assert.equal(pkg.dependencies, undefined, 'zero runtime dependencies');
});

test('C-M4: everything the CLI imports, transitively, is inside src/cli or src/core', () => {
  const seen = new Set<string>();
  const walk = (rel: string): void => {
    if (seen.has(rel)) return;
    seen.add(rel);
    for (const m of read(rel).matchAll(/from '(\.[^']+)'/g)) {
      const target = new URL(m[1]!, new URL(`../${rel}`, import.meta.url)).pathname.replace(/^.*\/who-can-publish[^/]*\//, '');
      walk(target.replace(/^.*?(src\/)/, '$1'));
    }
  };
  walk('src/cli/main.ts');
  assert.ok(seen.size > 5);
  for (const f of seen) assert.match(f, /^src\/(cli|core)\//, f);
});

test('C-M6: the README states the fixed fix list, counted skips, shrinkwrap rule and the unresolved warning', () => {
  const readme = read('README.md');
  for (const phrase of ['fixed list of 5', 'counted, not listed', 'when you give its path explicitly', 'Entries without `resolved`', 'reviewing lockfile changes']) {
    assert.ok(readme.includes(phrase), phrase);
  }
  assert.doesNotMatch(readme, /matching what the report found|are listed and left out/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Facts } from '../src/core/facts.ts';
import type { VersionFacts } from '../src/core/types.ts';
import { formatReport } from '../src/cli/format.ts';
import { packageVersion, readLockfile, run } from '../src/cli/main.ts';
import { buildReport } from '../src/core/report.ts';
import type { Report } from '../src/core/report.ts';

type Pkg = [name: string, version: string, installScript?: boolean];

const lock = (pkgs: Pkg[], over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    name: 'app',
    lockfileVersion: 3,
    packages: {
      '': { name: 'app' },
      ...Object.fromEntries(
        pkgs.map(([name, version, hasInstallScript]) => [
          `node_modules/${name}`,
          {
            version,
            resolved: `https://registry.npmjs.org/${name}/-/${name.slice(name.lastIndexOf('/') + 1)}-${version}.tgz`,
            ...(hasInstallScript ? { hasInstallScript: true } : {}),
          },
        ]),
      ),
    },
    ...over,
  });

const vf = (name: string, version: string, over: Partial<VersionFacts> = {}): VersionFacts => ({
  name, version, publisher: 'alice', trusted: false, provenance: false, installScript: false, ...over,
});

// a: trusted, 2 accounts. b: token publish, 3 accounts, install script. c: token publish, 1 account.
function fakeFacts(): Facts & { calls: string[] } {
  const calls: string[] = [];
  const collabs: Record<string, string[]> = { a: ['alice', 'renovate-bot'], b: ['alice', 'bob', 'carol'], c: ['bob'] };
  return {
    calls,
    async version(name, version) {
      calls.push(`v:${name}@${version}`);
      if (name === 'gone') return 'not-found';
      if (name === 'flaky') return 'failed';
      return vf(name, version, { trusted: name === 'a', provenance: name === 'a' });
    },
    async collaborators(name) {
      calls.push(`c:${name}`);
      return collabs[name] ?? ['zed'];
    },
  };
}

function harness(files: Record<string, string>, facts: Facts = fakeFacts(), isTTY = false) {
  const out: string[] = [];
  const err: string[] = [];
  const reads: string[] = [];
  const io = {
    async readFile(p: string): Promise<string> {
      reads.push(p);
      const text = files[p];
      if (text === undefined) throw Object.assign(new Error(`ENOENT: no such file, open '${p}'`), { code: 'ENOENT' });
      return text;
    },
    stdout: (s: string) => void out.push(s),
    stderr: (s: string) => void err.push(s),
    facts,
    isTTY,
  };
  return { io, out: () => out.join(''), err: () => err.join(''), reads };
}

const basic = lock([['a', '1.0.0'], ['b', '2.0.0', true], ['c', '3.0.0']]);

test('no args reads package-lock.json', async () => {
  const h = harness({ 'package-lock.json': basic });
  assert.equal(await run([], h.io), 0);
  assert.deepEqual(h.reads, ['package-lock.json']);
});

test('a path argument is read instead of the default', async () => {
  const h = harness({ 'sub/lock.json': basic });
  assert.equal(await run(['sub/lock.json'], h.io), 0);
  assert.deepEqual(h.reads, ['sub/lock.json']);
});

test('--json prints parseable JSON whose totals match', async () => {
  const h = harness({ 'package-lock.json': basic });
  assert.equal(await run(['--json'], h.io), 0);
  const report = JSON.parse(h.out()) as Report;
  assert.equal(report.totals.packages, 3);
  assert.equal(report.totals.accounts, 4);
  assert.deepEqual(report.history, { status: 'unavailable' });
});

test('text output starts with the accounts headline', async () => {
  const h = harness({ 'package-lock.json': basic });
  await run([], h.io);
  assert.match(h.out(), /^4 npm accounts? can publish code into this app/);
});

test('text output reports trusted publishing, install scripts and the history line', async () => {
  const h = harness({ 'package-lock.json': basic });
  await run([], h.io);
  const text = h.out();
  assert.match(text, /1 of 3 locked versions published via trusted publishing/);
  assert.match(text, /install scripts/i);
  assert.match(text, /b@2\.0\.0/);
  assert.match(text, /History signals: run on the web report/);
  assert.doesNotMatch(text, /secure/i);
  assert.doesNotMatch(text, /\bpeople\b/i);
});

test('top exposed lists collaborator usernames, and no account ranking is printed', async () => {
  const h = harness({ 'package-lock.json': basic });
  await run([], h.io);
  const text = h.out();
  assert.match(text, /b@2\.0\.0.*alice.*bob.*carol/);
  assert.doesNotMatch(text, /\b(alice|bob|carol)\b\S*\s*[:-]\s*\d+ packages/);
});

test('control characters in usernames are stripped from text output', async () => {
  const facts = fakeFacts();
  facts.collaborators = async () => ['ev\x1b]52;c;AAAA\x07il'];
  const h = harness({ 'package-lock.json': basic }, facts);
  await run([], h.io);
  assert.doesNotMatch(h.out(), /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
});

test('--help prints usage and exits 0', async () => {
  const h = harness({});
  assert.equal(await run(['--help'], h.io), 0);
  assert.match(h.out(), /Usage: who-can-publish/);
  assert.deepEqual(h.reads, []);
});

test('unknown flag exits 2 with a stderr message', async () => {
  const h = harness({});
  assert.equal(await run(['--nope'], h.io), 2);
  assert.match(h.err(), /nope/);
});

test('a missing file exits 2 with "not found"', async () => {
  const h = harness({});
  assert.equal(await run([], h.io), 2);
  assert.match(h.err(), /not found/);
  assert.equal(h.out(), '');
});

test('lockfile v1 exits 2 with the LockfileError message', async () => {
  const h = harness({ 'package-lock.json': JSON.stringify({ lockfileVersion: 1, dependencies: {} }) });
  assert.equal(await run([], h.io), 2);
  assert.match(h.err(), /lockfile v1 is not supported/);
});

test('a file over 10 MB exits 2 with "larger than 10 MB"', async () => {
  const h = harness({ 'package-lock.json': ' '.repeat(10 * 1024 * 1024 + 1) });
  assert.equal(await run([], h.io), 2);
  assert.match(h.err(), /larger than 10 MB/);
});

test('an empty lockfile exits 0 with 0 npm accounts', async () => {
  const h = harness({ 'package-lock.json': lock([]) });
  assert.equal(await run([], h.io), 0);
  assert.match(h.out(), /^0 npm accounts?/);
});

test('an unexpected error exits 1', async () => {
  const facts = fakeFacts();
  facts.version = async () => { throw new Error('boom'); };
  const h = harness({ 'package-lock.json': basic }, facts);
  assert.equal(await run([], h.io), 1);
  assert.match(h.err(), /unexpected error/i);
});

test('facts are fetched once per locked version and once per distinct name', async () => {
  const facts = fakeFacts();
  const text = JSON.parse(lock([['a', '1.0.0'], ['c', '3.0.0']]));
  text.packages['node_modules/x/node_modules/a'] = {
    version: '1.1.0',
    resolved: 'https://registry.npmjs.org/a/-/a-1.1.0.tgz',
  };
  const h = harness({ 'package-lock.json': JSON.stringify(text) }, facts);
  await run([], h.io);
  assert.deepEqual(facts.calls.filter((c) => c.startsWith('v:')).sort(), ['v:a@1.0.0', 'v:a@1.1.0', 'v:c@3.0.0']);
  assert.deepEqual(facts.calls.filter((c) => c.startsWith('c:')).sort(), ['c:a', 'c:c']);
});

test('registry lookups never exceed 16 in flight', async () => {
  let inFlight = 0;
  let peak = 0;
  const slow = async <T>(v: T): Promise<T> => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    return v;
  };
  const pkgs: Pkg[] = Array.from({ length: 60 }, (_, i) => [`p${i}`, '1.0.0']);
  const facts: Facts = {
    version: (n, v) => slow(vf(n, v)),
    collaborators: () => slow(['alice']),
  };
  const h = harness({ 'package-lock.json': lock(pkgs) }, facts);
  assert.equal(await run([], h.io), 0);
  assert.ok(peak <= 16 && peak > 1, `peak was ${peak}`);
});

test('mismatched lockfile entries print a tampering warning', async () => {
  const text = JSON.parse(lock([['a', '1.0.0']]));
  text.packages['node_modules/a'].version = '9.9.9';
  const h = harness({ 'package-lock.json': JSON.stringify(text) });
  await run([], h.io);
  assert.match(h.out(), /^Warning: 1 mismatched lockfile entry names a different package or version than the tarball it resolves to/m);
});

test('failed and not-found lookups print an incompleteness line with both counts and no names', async () => {
  const h = harness({ 'package-lock.json': lock([['a', '1.0.0'], ['gone', '1.0.0'], ['flaky', '1.0.0']]) });
  await run([], h.io);
  const text = h.out();
  assert.match(text, /may be incomplete/);
  assert.match(text, /1 not found/);
  assert.match(text, /1 failed/);
  assert.doesNotMatch(text, /gone|flaky/);
  assert.doesNotMatch(h.err(), /gone/);
});

test('no incompleteness line when every lookup succeeded', async () => {
  const h = harness({ 'package-lock.json': basic });
  await run([], h.io);
  assert.doesNotMatch(h.out(), /incomplete/);
});

test('color: false output has no escape codes, even on a TTY with NO_COLOR set', async () => {
  const prev = process.env.NO_COLOR;
  process.env.NO_COLOR = '1';
  try {
    const h = harness({ 'package-lock.json': basic }, fakeFacts(), true);
    await run([], h.io);
    assert.doesNotMatch(h.out(), /\x1b\[/);
  } finally {
    if (prev === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prev;
  }
});

test('a TTY without NO_COLOR gets color; a pipe does not', async () => {
  const prev = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try {
    const tty = harness({ 'package-lock.json': basic }, fakeFacts(), true);
    await run([], tty.io);
    assert.match(tty.out(), /\x1b\[/);
    const pipe = harness({ 'package-lock.json': basic }, fakeFacts(), false);
    await run([], pipe.io);
    assert.doesNotMatch(pipe.out(), /\x1b\[/);
  } finally {
    if (prev !== undefined) process.env.NO_COLOR = prev;
  }
});

test('--json never carries color, even on a TTY', async () => {
  const h = harness({ 'package-lock.json': basic }, fakeFacts(), true);
  await run(['--json'], h.io);
  assert.doesNotThrow(() => JSON.parse(h.out()));
});

test('formatReport renders ready and pending history states', () => {
  const parsed = { packages: [], skipped: { nonRegistry: 0, bundled: 0, invalid: 0 }, mismatched: 0, unresolved: 0 };
  const ready = buildReport({
    parsed, versions: new Map(), collaborators: new Map(),
    history: { status: 'ready', signals: [{ kind: 'trust-downgrade', name: 'a', version: '1.0.0', publisher: 'alice' }] },
  });
  assert.match(formatReport(ready, { color: false }), /trust-downgrade.*a@1\.0\.0/);
  const pending = buildReport({
    parsed, versions: new Map(), collaborators: new Map(),
    history: { status: 'pending', pendingPackages: 4 },
  });
  assert.match(formatReport(pending, { color: false }), /History signals: pending \(4 packages\)/);
});

test('readLockfile rejects a file over 10 MB before reading it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wcp-'));
  try {
    const big = join(dir, 'big.json');
    await writeFile(big, '');
    await truncate(big, 10 * 1024 * 1024 + 1);
    await assert.rejects(readLockfile(big), /larger than 10 MB/);
    const small = join(dir, 'small.json');
    await writeFile(small, '{}');
    assert.equal(await readLockfile(small), '{}');
    await assert.rejects(readLockfile(join(dir, 'nope.json')), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('packageVersion reads the version from package.json', async () => {
  assert.match(await packageVersion(), /^\d+\.\d+\.\d+/);
});

test('S-L4: entries without resolved print a warning with the count; none, no warning', async () => {
  const text = JSON.parse(lock([['a', '1.0.0'], ['b', '1.0.0'], ['c', '1.0.0']]));
  delete text.packages['node_modules/a'].resolved;
  delete text.packages['node_modules/b'].resolved;
  const h = harness({ 'package-lock.json': JSON.stringify(text) });
  assert.equal(await run([], h.io), 0);
  assert.match(h.out(), /^Warning: 2 lockfile entries have no resolved URL; these names were looked up on the public npm registry/m);
  const clean = harness({ 'package-lock.json': lock([['a', '1.0.0']]) });
  await run([], clean.io);
  assert.doesNotMatch(clean.out(), /no resolved URL/);
  const one = JSON.parse(lock([['a', '1.0.0']]));
  delete one.packages['node_modules/a'].resolved;
  const h1 = harness({ 'package-lock.json': JSON.stringify(one) });
  await run([], h1.io);
  assert.match(h1.out(), /^Warning: 1 lockfile entry has no resolved URL; this name was looked up on the public npm registry/m);
});

test('the headline pluralizes: 1 npm account, 4 npm accounts', async () => {
  const one = harness({ 'package-lock.json': lock([['c', '3.0.0']]) });
  await run([], one.io);
  assert.match(one.out(), /^1 npm account can publish code into this app/);
  assert.doesNotMatch(one.out(), /^1 npm accounts/);
  const four = harness({ 'package-lock.json': basic });
  await run([], four.io);
  assert.match(four.out(), /^4 npm accounts can publish code into this app/);
});

test('a fix with a setting prints it under the title', async () => {
  const h = harness({ 'package-lock.json': basic });
  await run([], h.io);
  assert.match(h.out(), /^  Wait before adopting new releases: https:\/\/\S+\n    setting: min-release-age\n/m);
  assert.match(h.out(), /^    setting: ignore-scripts=true$/m);
  assert.match(h.out(), /^    setting: trustPolicy: no-downgrade$/m);
});

function dirHarness(files: Record<string, string>, dirs: string[], deny: string[] = []) {
  const h = harness(files);
  const read = h.io.readFile;
  h.io.readFile = async (p: string) => {
    if (dirs.includes(p)) {
      h.reads.push(p);
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read`), { code: 'EISDIR' });
    }
    if (deny.includes(p)) {
      h.reads.push(p);
      throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' });
    }
    return read(p);
  };
  return h;
}

test('triage 15: a directory argument reads <dir>/package-lock.json', async () => {
  for (const [arg, target] of [['.', 'package-lock.json'], ['proj', 'proj/package-lock.json'], ['proj/', 'proj/package-lock.json']] as const) {
    const h = dirHarness({ [target]: basic }, [arg]);
    assert.equal(await run([arg], h.io), 0, arg);
    assert.deepEqual(h.reads, [arg, target]);
    assert.doesNotMatch(h.err(), /unexpected error/);
  }
  const missing = dirHarness({}, ['proj']);
  assert.equal(await run(['proj'], missing.io), 2);
  assert.match(missing.err(), /lockfile not found: proj\/package-lock\.json/);
});

test('triage 15: a directory argument works against the real file system, and EACCES exits 2 with a clear message', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wcp-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package-lock.json'), basic);
  const real = (h: ReturnType<typeof harness>) => ({ ...h.io, readFile: readLockfile });
  const h = harness({});
  assert.equal(await run([dir], real(h)), 0, h.err());
  assert.match(h.out(), /^4 npm accounts/);
  if (process.getuid?.() !== 0) {
    await chmod(join(dir, 'package-lock.json'), 0o000);
    const denied = harness({});
    assert.equal(await run([dir], real(denied)), 2);
    assert.match(denied.err(), /permission denied/);
    assert.doesNotMatch(denied.err(), /unexpected error/);
  }
});

test('triage 15: EACCES on the lockfile exits 2 with a permission message that names the path', async () => {
  const h = dirHarness({}, [], ['package-lock.json']);
  assert.equal(await run([], h.io), 2);
  assert.match(h.err(), /^cannot read package-lock\.json: permission denied\n/);
});

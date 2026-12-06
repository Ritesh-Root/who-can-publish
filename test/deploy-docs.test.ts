import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const doc = read('deploy/DEPLOY.md');

/** The body of the `bash <<'EOF'` block in DEPLOY.md whose first line after `set -euo pipefail` starts with `firstLine`. */
function block(firstLine: string): string {
  const start = doc.indexOf(`bash <<'EOF'\nset -euo pipefail\n${firstLine}`);
  assert.ok(start >= 0, `block starting ${firstLine}`);
  const bodyStart = start + "bash <<'EOF'\n".length;
  return doc.slice(bodyStart, doc.indexOf('\nEOF\n', bodyStart));
}

// Runs a doc block with stub commands first on PATH; every stub appends "name args" to the log.
function runBlock(body: string, env: Record<string, string>, stubs: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wcp-doc-'));
  try {
    const log = join(dir, 'log');
    writeFileSync(log, '');
    for (const name of ['apt-get', 'ufw', 'curl', 'gpg', 'sha256sum', 'tar', 'uname']) {
      const custom = stubs[name] ?? '';
      writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${custom}\n`);
      chmodSync(join(dir, name), 0o755);
    }
    const r = spawnSync('bash', ['-c', body], { env: { PATH: `${dir}:/usr/bin:/bin`, ...env }, encoding: 'utf8', cwd: dir });
    return { status: r.status, log: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean), err: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('triage 46: the ufw block stops before enabling the firewall when OWNER_IP is empty or a placeholder', () => {
  const body = block('case "$OWNER_IP"');
  for (const ip of ['', '__OWNER_IP__', '__x']) {
    const r = runBlock(body, { OWNER_IP: ip });
    assert.equal(r.status, 1, JSON.stringify(ip));
    assert.deepEqual(r.log, [], `nothing ran for ${JSON.stringify(ip)}`);
    assert.match(r.err, /OWNER_IP is empty or still a placeholder/);
  }
});

test('triage 46: with a real address the SSH allow rule comes before ufw enable, and a failed rule stops the block', () => {
  const body = block('case "$OWNER_IP"');
  const ok = runBlock(body, { OWNER_IP: '203.0.113.9' });
  assert.equal(ok.status, 0);
  const rule = ok.log.indexOf('ufw allow from 203.0.113.9 to any port 22 proto tcp');
  assert.ok(rule >= 0 && rule < ok.log.indexOf('ufw --force enable'), ok.log.join('\n'));
  const failing = runBlock(body, { OWNER_IP: '203.0.113.9' }, { ufw: 'case "$*" in "allow from"*) exit 1 ;; esac' });
  assert.notEqual(failing.status, 0);
  assert.ok(!failing.log.includes('ufw --force enable'), failing.log.join('\n'));
});

test('triage 48: a checksum failure stops the Node block before tar and before node --version', () => {
  const body = block('V=v24');
  const stubs = {
    uname: 'echo x86_64',
    curl: 'for a in "$@"; do f=${a##*/}; done; case "$f" in SHASUMS256.txt) printf "00  node-v24.23.0-linux-x64.tar.xz\\n00  node-v24.23.0-linux-arm64.tar.xz\\n" > "$f" ;; *) : > "$f" ;; esac',
    gpg: 'echo "[GNUPG:] VALIDSIG a b c d e f g h i 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356"',
  };
  const bad = runBlock(body, {}, { ...stubs, sha256sum: 'exit 1' });
  assert.notEqual(bad.status, 0);
  assert.doesNotMatch(bad.err, /usr\/local\/bin\/node/, 'node --version must not run after a checksum failure');
  assert.ok(!bad.log.some((l) => l.startsWith('tar ')), bad.log.join('\n'));
  const good = runBlock(body, {}, { ...stubs, sha256sum: 'exit 0' });
  assert.ok(good.log.some((l) => l.startsWith('tar -xJf node-v24.23.0-linux-x64.tar.xz')), good.log.join('\n'));
});

test('deploy files: nginx limit log levels, sshd expectations, backfill concurrency, CI install flags', () => {
  const nginx = read('deploy/nginx.conf');
  assert.match(nginx, /^\s*limit_req_log_level info;$/m);
  assert.match(nginx, /^\s*limit_conn_log_level info;$/m);
  assert.match(doc, /^BACKFILL_CONCURRENCY=2$/m);
  assert.doesNotMatch(doc, /BACKFILL_CONCURRENCY=1/);
  assert.ok(doc.includes('one `allowusers` line per user, `allowusers deploy` and `allowusers root`'));
  assert.doesNotMatch(doc, /`allowusers deploy root`/);
  assert.doesNotMatch(doc, /so no client IPs are kept/);
  assert.ok(doc.includes('`client: <address>`'), 'privacy section says what the error log can hold');
  assert.match(read('.github/workflows/ci.yml'), /^\s*- run: npm ci --ignore-scripts$/m);
});

test('every apt-get line in a doc heredoc is non-interactive and cannot read the rest of the script from stdin', () => {
  const lines = doc.split('\n').filter((l) => /\bapt-get\b/.test(l) && !l.startsWith('`'));
  assert.ok(lines.length >= 2);
  for (const l of lines) {
    assert.match(l, /^DEBIAN_FRONTEND=noninteractive apt-get /, l);
    assert.match(l, / <\/dev\/null$/, l);
  }
});

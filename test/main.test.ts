import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';

const MAIN = new URL('../src/server/main.ts', import.meta.url).pathname;

function run(env: Record<string, string>) {
  const r = spawnSync(process.execPath, [MAIN], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8', timeout: 10_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('missing DATABASE_URL exits 2 with a fixed message', () => {
  const r = run({ ALLOWED_HOSTS: 'host-secret.invalid' });
  assert.equal(r.code, 2);
  assert.match(r.out, /DATABASE_URL and ALLOWED_HOSTS are required/);
  assert.ok(!r.out.includes('host-secret'));
});

test('missing ALLOWED_HOSTS exits 2 without printing the database URL', () => {
  const r = run({ DATABASE_URL: 'postgres://user:pw-secret@db-secret.invalid:5432/x?sslmode=require' });
  assert.equal(r.code, 2);
  assert.match(r.out, /DATABASE_URL and ALLOWED_HOSTS are required/);
  assert.ok(!r.out.includes('pw-secret') && !r.out.includes('db-secret'));
});

test('an unusable DATABASE_URL, PORT or BACKFILL_CONCURRENCY exits 2 without echoing values', () => {
  const ok = { DATABASE_URL: 'postgres://user:pw-secret@db-secret.invalid:5432/x?sslmode=require', ALLOWED_HOSTS: 'h.invalid' };
  const cases: Record<string, string>[] = [
    { DATABASE_URL: 'postgres://user:pw-secret@db-secret.invalid/x?sslmode=disable' },
    { PORT: 'port-secret' },
    { PORT: '70000' },
    { BACKFILL_CONCURRENCY: '0' },
    { BACKFILL_CONCURRENCY: '5' },
    { BACKFILL_CONCURRENCY: 'conc-secret' },
  ];
  for (const bad of cases) {
    const r = run({ ...ok, ...bad });
    assert.equal(r.code, 2, JSON.stringify(Object.keys(bad)));
    assert.ok(!/secret/.test(r.out), r.out);
  }
});

test('with a valid environment it binds 127.0.0.1, enforces the host allowlist and answers 503 when the database is unreachable', async () => {
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(p));
    });
  });
  const child = spawn(process.execPath, [MAIN], {
    env: {
      PATH: process.env.PATH ?? '',
      DATABASE_URL: 'postgres://user:pw@db.invalid:5432/x?sslmode=require',
      ALLOWED_HOSTS: 'wcp.test',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let out = '';
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (d: Buffer) => {
        out += d;
        if (out.includes('\n')) resolve();
      });
      child.once('exit', () => reject(new Error('exited early')));
    });
    assert.equal(out, `listening on 127.0.0.1:${port}\n`);
    const get = (host: string) =>
      new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/api/trend', headers: { host } }, (res) => (res.resume(), resolve(res.statusCode!))).on('error', reject);
      });
    assert.equal(await get('evil.example'), 421);
    assert.equal(await get('wcp.test'), 503);
  } finally {
    child.kill('SIGTERM');
  }
});

test('C-M5: PORT defaults to 8787', async (t) => {
  const free = await new Promise<boolean>((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(8787, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
  if (!free) return t.skip('port 8787 is in use on this machine');
  const child = spawn(process.execPath, [MAIN], {
    env: { PATH: process.env.PATH ?? '', DATABASE_URL: 'postgres://user:pw@db.invalid:5432/x?sslmode=require', ALLOWED_HOSTS: 'wcp.test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const out = await new Promise<string>((resolve, reject) => {
      let text = '';
      child.stdout.on('data', (d: Buffer) => {
        text += d;
        if (text.includes('\n')) resolve(text);
      });
      child.once('exit', () => reject(new Error('exited early')));
    });
    assert.equal(out, 'listening on 127.0.0.1:8787\n');
  } finally {
    child.kill('SIGTERM');
  }
});

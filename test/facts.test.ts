import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mapPool } from '../src/core/pool.ts';
import { registryFacts } from '../src/core/facts.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const UA = 'who-can-publish/0.1.0 (+https://github.com/example/who-can-publish)';

type Call = { url: string; headers: Headers; redirect: RequestRedirect | undefined };
// Fake fetch: replies come from the queue in order; the last reply repeats.
function fakeFetch(replies: Array<Response | Error>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    if (reply instanceof Error) throw reply;
    return reply.clone();
  }) as typeof fetch;
  return { calls, impl };
}
const json = (body: string, status = 200) => new Response(body, { status });
const make = (replies: Array<Response | Error>) => {
  const f = fakeFetch(replies);
  return { ...f, facts: registryFacts({ fetch: f.impl, userAgent: UA, retryDelayMs: 0 }) };
};

function keysDeep(value: unknown, out: string[] = []): string[] {
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      keysDeep(v, out);
    }
  }
  return out;
}

test('mapPool never exceeds the limit and keeps input order', async () => {
  let active = 0;
  let peak = 0;
  const out = await mapPool([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10 - n));
    active--;
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
  assert.equal(peak, 3);
});

test('version requests the encoded registry URL with the user-agent header', async () => {
  const { calls, facts } = make([json(fixture('manifest-trusted.json'))]);
  await facts.version('@babel/core', '7.0.0');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://registry.npmjs.org/@babel%2fcore/7.0.0');
  assert.equal(calls[0]!.headers.get('user-agent'), UA);
});

test('trusted publisher manifest maps to trusted and provenance', async () => {
  const { facts } = make([json(fixture('manifest-trusted.json'))]);
  assert.deepEqual(await facts.version('@babel/core', '7.0.0'), {
    name: '@babel/core',
    version: '7.0.0',
    publisher: 'GitHub Actions',
    trusted: true,
    provenance: true,
    installScript: false,
  });
});

test('token publish manifest maps to untrusted without provenance', async () => {
  const { facts } = make([json(fixture('manifest-token.json'))]);
  assert.deepEqual(await facts.version('left-padder', '1.0.0'), {
    name: 'left-padder',
    version: '1.0.0',
    publisher: 'alice',
    trusted: false,
    provenance: false,
    installScript: false,
  });
});

test('a lifecycle install script sets installScript', async () => {
  for (const hook of ['preinstall', 'install', 'postinstall']) {
    const manifest = { ...JSON.parse(fixture('manifest-token.json')), scripts: { [hook]: 'node x.js' } };
    const { facts } = make([json(JSON.stringify(manifest))]);
    const r = await facts.version('left-padder', '1.0.0');
    assert.equal(typeof r === 'object' && r.installScript, true, hook);
  }
});

test('a manifest without _npmUser gives a null publisher', async () => {
  const { _npmUser, ...rest } = JSON.parse(fixture('manifest-token.json'));
  void _npmUser;
  const { facts } = make([json(JSON.stringify(rest))]);
  const r = await facts.version('left-padder', '1.0.0');
  assert.equal(typeof r === 'object' && r.publisher, null);
});

test('results never carry maintainer emails', async () => {
  for (const name of ['manifest-trusted.json', 'manifest-token.json']) {
    const { facts } = make([json(fixture(name))]);
    const result = await facts.version('left-padder', '1.0.0');
    assert.ok(typeof result === 'object');
    assert.ok(!keysDeep(result).some((k) => k.toLowerCase() === 'email'), name);
    assert.ok(!JSON.stringify(result).includes('maint@example.test'), name);
  }
  const { facts } = make([json(fixture('collaborators.json'))]);
  assert.ok(!JSON.stringify(await facts.collaborators('left-padder')).includes('@'));
});

test('collaborators returns the sorted account names', async () => {
  const { calls, facts } = make([json(fixture('collaborators.json'))]);
  assert.deepEqual(await facts.collaborators('@scope/pkg'), ['alice', 'bob']);
  assert.equal(calls[0]!.url, 'https://registry.npmjs.org/-/package/@scope%2fpkg/collaborators');
  assert.equal(calls[0]!.headers.get('user-agent'), UA);
});

test('404 gives not-found for both calls', async () => {
  const a = make([json('{}', 404)]);
  assert.equal(await a.facts.version('gone', '1.0.0'), 'not-found');
  assert.equal(a.calls.length, 1);
  const b = make([json('{}', 404)]);
  assert.equal(await b.facts.collaborators('gone'), 'not-found');
});

test('429 then 200 retries once and succeeds', async () => {
  const { calls, facts } = make([json('{}', 429), json(fixture('manifest-token.json'))]);
  const r = await facts.version('left-padder', '1.0.0');
  assert.equal(typeof r, 'object');
  assert.equal(calls.length, 2);
});

test('500 then 500 gives failed after exactly two calls', async () => {
  const { calls, facts } = make([json('{}', 500), json('{}', 500)]);
  assert.equal(await facts.version('left-padder', '1.0.0'), 'failed');
  assert.equal(calls.length, 2);
});

test('a throwing fetch gives failed after one retry', async () => {
  const { calls, facts } = make([new TypeError('network down')]);
  assert.equal(await facts.version('left-padder', '1.0.0'), 'failed');
  assert.equal(await facts.collaborators('left-padder'), 'failed');
  assert.equal(calls.length, 4);
});

test('other 4xx statuses fail without retry', async () => {
  const { calls, facts } = make([json('{}', 403)]);
  assert.equal(await facts.version('left-padder', '1.0.0'), 'failed');
  assert.equal(calls.length, 1);
});

test('a malformed body gives failed', async () => {
  const { facts } = make([json('not json')]);
  assert.equal(await facts.version('left-padder', '1.0.0'), 'failed');
  assert.equal(await facts.collaborators('left-padder'), 'failed');
});

test('a non-object collaborators body gives failed', async () => {
  const { facts } = make([json('[1,2]')]);
  assert.equal(await facts.collaborators('left-padder'), 'failed');
});

test('invalid names and versions fail without calling fetch', async () => {
  const { calls, facts } = make([json(fixture('manifest-token.json'))]);
  assert.equal(await facts.version('../x', '1.0.0'), 'failed');
  assert.equal(await facts.version('left-padder', '../1.0.0'), 'failed');
  assert.equal(await facts.version('left-padder', 'latest'), 'failed');
  assert.equal(await facts.collaborators('../x'), 'failed');
  assert.equal(calls.length, 0);
});

test('S-M2: requests refuse redirects', async () => {
  const { calls, facts } = make([json(fixture('manifest-trusted.json')), json('{"alice":"write"}')]);
  await facts.version('@babel/core', '7.0.0');
  await facts.collaborators('left-pad');
  assert.deepEqual(calls.map((c) => c.redirect), ['error', 'error']);
});

// A fresh Response per call: cancelling one half of a cloned (tee'd) body waits for the other half, which a fake never reads.
const fresh = (make: () => Response) => {
  let calls = 0;
  const impl = (async () => (calls++, make())) as typeof fetch;
  return { facts: registryFacts({ fetch: impl, userAgent: UA, retryDelayMs: 0 }), calls: () => calls };
};

test('S-M2: a version or collaborator body over 2 MB is failed, without a retry', async () => {
  const big = `{"pad":"${'x'.repeat(2 * 1024 * 1024)}"}`;
  const v = fresh(() => json(big));
  assert.equal(await v.facts.version('left-pad', '1.0.0'), 'failed');
  assert.equal(v.calls(), 1);
  const c = fresh(() => json(big));
  assert.equal(await c.facts.collaborators('left-pad'), 'failed');
  assert.equal(c.calls(), 1);
  // A declared length over the cap is refused too, and a body just under it still parses.
  const declared = fresh(() => new Response('{}', { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } }));
  assert.equal(await declared.facts.collaborators('left-pad'), 'failed');
  const small = fresh(() => json(`{"a":"${'x'.repeat(1024 * 1024)}"}`));
  assert.deepEqual(await small.facts.collaborators('left-pad'), ['a']);
});

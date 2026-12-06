// Hand-run check against the real npm registry: `node scripts/smoke.ts`. Not part of `npm test` or CI.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registryFacts } from '../src/core/facts.ts';
import { userAgent } from '../src/core/user-agent.ts';
import type { Report } from '../src/core/report.ts';
import { run } from '../src/cli/main.ts';

const out: string[] = [];
const err: string[] = [];
const code = await run(['--json', 'test/fixtures/lock-v3-basic.json'], {
  readFile: (p) => readFile(p, 'utf8'),
  stdout: (s) => void out.push(s),
  stderr: (s) => void err.push(s),
  facts: registryFacts({ userAgent: userAgent('smoke') }),
  isTTY: false,
});
assert.equal(code, 0, err.join(''));
const report = JSON.parse(out.join('')) as Report;
assert.ok(report.totals.accounts > 0, 'expected at least one account');
console.log(`smoke ok: ${report.totals.packages} packages, ${report.totals.accounts} accounts, ${report.totals.trusted} trusted, ${report.totals.notFound} not found, ${report.totals.failed} failed`);

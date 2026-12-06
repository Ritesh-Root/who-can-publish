import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { userAgent } from '../src/core/user-agent.ts';

test('S-L1: the User-Agent names the real repository and no placeholder is left in shipped files', () => {
  assert.equal(userAgent('1.2.3'), 'who-can-publish/1.2.3 (+https://github.com/Ritesh-Root/who-can-publish)');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { repository: { url: string } };
  assert.equal(pkg.repository.url, 'git+https://github.com/Ritesh-Root/who-can-publish.git');
  for (const f of ['src/server/main.ts', 'src/cli/main.ts', 'scripts/dev.ts', 'scripts/seed.ts', 'scripts/smoke.ts', 'README.md']) {
    assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /\/OWNER\//, f);
  }
});

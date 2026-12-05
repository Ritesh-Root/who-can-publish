#!/usr/bin/env node
// Installed root-owned as /usr/local/lib/wcp/check-lockfile.mjs. The deploy user runs it with plain
// node before `npm ci`: every locked package must come from the npm registry with an integrity hash.
// Usage: node check-lockfile.mjs [package-lock.json]
import { readFileSync } from 'node:fs';

const REGISTRY = 'https://registry.npmjs.org/';
const file = process.argv[2] ?? 'package-lock.json';

let packages;
try {
  packages = JSON.parse(readFileSync(file, 'utf8')).packages;
} catch {
  process.stderr.write(`cannot read ${file}\n`);
  process.exit(1);
}
if (packages === null || typeof packages !== 'object' || Array.isArray(packages)) {
  process.stderr.write('lockfile has no packages object\n');
  process.exit(1);
}

const bad = [];
for (const [key, entry] of Object.entries(packages)) {
  if (key === '') continue;
  const ok =
    entry !== null &&
    typeof entry === 'object' &&
    entry.link !== true &&
    typeof entry.resolved === 'string' &&
    entry.resolved.startsWith(REGISTRY) &&
    typeof entry.integrity === 'string' &&
    entry.integrity !== '';
  if (!ok) bad.push(key);
}
if (bad.length > 0) {
  process.stderr.write(`lockfile entries not from ${REGISTRY} with an integrity hash, or linked:\n${bad.map((k) => `  ${k}\n`).join('')}`);
  process.exit(1);
}

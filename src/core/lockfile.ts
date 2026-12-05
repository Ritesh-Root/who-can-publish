import type { LockedPackage, ParsedLockfile } from './types.ts';
import { isValidName, isValidVersion } from './validate.ts';

const REGISTRY_PREFIX = 'https://registry.npmjs.org/';
const NM = 'node_modules/';

export class LockfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockfileError';
  }
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseLockfile(text: string): ParsedLockfile {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new LockfileError('lockfile is not valid JSON');
  }
  if (!isObject(root)) throw new LockfileError('lockfile is not a JSON object');
  const v = root.lockfileVersion;
  if (v === 1) throw new LockfileError('lockfile v1 is not supported; run `npm install` with npm 7 or newer to upgrade it to v2 or v3');
  if (v !== 2 && v !== 3) throw new LockfileError('unsupported or missing lockfileVersion (need 2 or 3)');
  if (!isObject(root.packages)) throw new LockfileError('lockfile has no "packages" section');

  const packages: LockedPackage[] = [];
  const seen = new Set<string>();
  const skipped = { nonRegistry: 0, bundled: 0, invalid: 0 };

  for (const [path, entry] of Object.entries(root.packages)) {
    // workspace sources and the root entry live outside node_modules and are not installed packages
    if (!path.startsWith(NM) && !path.includes(`/${NM}`)) continue;
    if (!isObject(entry)) {
      skipped.invalid++;
      continue;
    }
    if (entry.inBundle === true) {
      skipped.bundled++;
      continue;
    }
    // a missing `resolved` is a registry dep (npm omits it when omit-lockfile-registry-resolved is set)
    const resolved = entry.resolved;
    if (entry.link === true || (resolved !== undefined && !(typeof resolved === 'string' && resolved.startsWith(REGISTRY_PREFIX)))) {
      skipped.nonRegistry++;
      continue;
    }
    const name = typeof entry.name === 'string' ? entry.name : path.slice(path.lastIndexOf(NM) + NM.length);
    const version = entry.version;
    if (!isValidName(name) || typeof version !== 'string' || !isValidVersion(version)) {
      skipped.invalid++;
      continue;
    }
    const key = `${name}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    packages.push({ name, version, hasInstallScript: entry.hasInstallScript === true });
  }
  return { packages, skipped };
}

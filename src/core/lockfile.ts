import type { LockedPackage, ParsedLockfile } from './types.ts';
import { isValidName, isValidVersion } from './validate.ts';

const REGISTRY_ORIGIN = 'https://registry.npmjs.org';
const NM = 'node_modules/';

export class LockfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockfileError';
  }
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

// The tarball URL is what npm installs, so it, not the entry's name/version fields, is the identity.
function identityFromTarball(url: URL): { name: string; version: string } | null {
  const sep = url.pathname.indexOf('/-/');
  if (sep < 1) return null;
  const name = url.pathname.slice(1, sep).replace(/%2f/i, '/');
  const file = url.pathname.slice(sep + 3);
  if (!isValidName(name)) return null;
  const base = name.slice(name.lastIndexOf('/') + 1);
  if (!file.startsWith(`${base}-`) || !file.endsWith('.tgz')) return null;
  const version = file.slice(base.length + 1, -4);
  return isValidVersion(version) ? { name, version } : null;
}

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
  let mismatched = 0;
  let unresolved = 0; // kept entries with no `resolved`: their claimed name is looked up on the public registry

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
    if (entry.link === true) {
      skipped.nonRegistry++;
      continue;
    }
    const claimedName = typeof entry.name === 'string' ? entry.name : path.slice(path.lastIndexOf(NM) + NM.length);
    const claimedVersion = entry.version;
    let name = claimedName;
    let version = claimedVersion;
    // a missing `resolved` keeps the claimed identity (npm omits it when omit-lockfile-registry-resolved is set)
    if (entry.resolved !== undefined) {
      let url: URL;
      try {
        if (typeof entry.resolved !== 'string') throw new TypeError('resolved is not a string');
        url = new URL(entry.resolved);
      } catch {
        skipped.invalid++;
        continue;
      }
      if (url.origin !== REGISTRY_ORIGIN) {
        skipped.nonRegistry++;
        continue;
      }
      const id = identityFromTarball(url);
      if (id === null) {
        skipped.invalid++;
        continue;
      }
      if (id.name !== claimedName || id.version !== claimedVersion) mismatched++;
      ({ name, version } = id);
    }
    if (!isValidName(name) || typeof version !== 'string' || !isValidVersion(version)) {
      skipped.invalid++;
      continue;
    }
    const key = `${name}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (entry.resolved === undefined) unresolved++;
    packages.push({ name, version, hasInstallScript: entry.hasInstallScript === true });
  }
  return { packages, skipped, mismatched, unresolved };
}

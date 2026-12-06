import { readLimited } from './limited.ts';
import type { VersionFacts } from './types.ts';
import { encodeName, isValidName, isValidVersion } from './validate.ts';

const REGISTRY = 'https://registry.npmjs.org';
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 2 * 1024 * 1024; // a version document or a collaborator list is far smaller
const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'];

export interface Facts {
  version(name: string, version: string): Promise<VersionFacts | 'not-found' | 'failed'>;
  collaborators(name: string): Promise<string[] | 'not-found' | 'failed'>;
}

type Fetched = { body: unknown } | 'not-found' | 'failed';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function registryFacts(opts: { fetch?: typeof fetch; userAgent: string; retryDelayMs?: number }): Facts {
  const doFetch = opts.fetch ?? fetch;
  const retryDelayMs = opts.retryDelayMs ?? 1000;

  // One retry on 429, 5xx or a network error. Other statuses are final.
  async function getJson(url: string): Promise<Fetched> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
      try {
        const res = await doFetch(url, {
          headers: { 'user-agent': opts.userAgent, accept: 'application/json' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: 'error',
        });
        if (res.status === 404) return 'not-found';
        if (res.status === 429 || res.status >= 500) {
          res.body?.cancel().catch(() => {}); // free the socket; never wait on it
          continue;
        }
        if (!res.ok) return 'failed';
        const text = await readLimited(res, MAX_BYTES);
        if (text === null) return 'failed'; // over the cap: final, a retry would read the same body
        return { body: JSON.parse(text) as unknown };
      } catch (err) {
        // A malformed body is final; network errors and timeouts get the retry.
        if (err instanceof SyntaxError) return 'failed';
      }
    }
    return 'failed';
  }

  return {
    async version(name, version) {
      if (!isValidName(name) || !isValidVersion(version)) return 'failed';
      const r = await getJson(`${REGISTRY}/${encodeName(name)}/${version}`);
      if (typeof r === 'string') return r;
      const m = r.body;
      if (!isObject(m)) return 'failed';
      // Only these fields leave this function; _npmUser.email and maintainers are dropped here.
      const user = isObject(m._npmUser) ? m._npmUser : {};
      const dist = isObject(m.dist) ? m.dist : {};
      const scripts = isObject(m.scripts) ? m.scripts : {};
      return {
        name,
        version,
        publisher: typeof user.name === 'string' ? user.name : null,
        trusted: isObject(user.trustedPublisher),
        provenance: isObject(dist.attestations),
        installScript: m.hasInstallScript === true || INSTALL_HOOKS.some((h) => h in scripts),
      };
    },

    async collaborators(name) {
      if (!isValidName(name)) return 'failed';
      const r = await getJson(`${REGISTRY}/-/package/${encodeName(name)}/collaborators`);
      if (typeof r === 'string') return r;
      if (!isObject(r.body)) return 'failed';
      return Object.keys(r.body).sort();
    },
  };
}

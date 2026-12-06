import { looksLikeBot } from './bots.ts';
import { FIXES } from './fixes.ts';
import type { Fix } from './fixes.ts';
import type { HistoryState, ParsedLockfile, VersionFacts } from './types.ts';

export type PackageRow = {
  name: string;
  version: string;
  collaborators: string[];
  publisher: string | null;
  trusted: boolean;
  provenance: boolean;
  installScript: boolean;
};

export type Report = {
  totals: {
    packages: number;
    accounts: number;
    botAccounts: number;
    trusted: number;
    provenance: number;
    installScripts: number;
    notFound: number;
    failed: number;
    nonRegistry: number;
    bundled: number;
    invalid: number;
    mismatched: number;
    unresolved: number;
  };
  // Counts only, by design: no account is ever ranked or named at app level.
  concentration: { maxPackagesPerAccount: number; accountsWith10Plus: number };
  packages: PackageRow[];
  topExposed: { name: string; version: string; collaboratorCount: number }[];
  history: HistoryState;
  fixes: Fix[];
};

export function buildReport(input: {
  parsed: ParsedLockfile;
  versions: Map<string, VersionFacts | 'not-found' | 'failed'>;
  collaborators: Map<string, string[] | 'not-found' | 'failed'>;
  history: HistoryState;
}): Report {
  const { parsed, versions, collaborators, history } = input;
  const packages: PackageRow[] = [];
  const packagesByAccount = new Map<string, Set<string>>();
  let notFound = 0;
  let failed = 0;
  const seen = new Set<string>();

  for (const locked of parsed.packages) {
    const key = `${locked.name}@${locked.version}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // A package is reported only when both lookups succeeded; a missing map entry counts as failed.
    const v = versions.get(key) ?? 'failed';
    const c = collaborators.get(locked.name) ?? 'failed';
    if (v === 'not-found' || (v !== 'failed' && c === 'not-found')) { notFound++; continue; }
    if (v === 'failed' || c === 'failed') { failed++; continue; }

    const accounts = [...new Set(c)];
    packages.push({
      name: locked.name,
      version: locked.version,
      collaborators: accounts,
      publisher: v.publisher,
      trusted: v.trusted,
      provenance: v.provenance,
      installScript: locked.hasInstallScript || v.installScript,
    });
    for (const a of accounts) {
      let names = packagesByAccount.get(a);
      if (!names) packagesByAccount.set(a, (names = new Set()));
      names.add(locked.name);
    }
  }

  const counts = [...packagesByAccount.values()].map((s) => s.size);
  const topExposed = packages
    .filter((p) => !p.trusted)
    .map((p) => ({ name: p.name, version: p.version, collaboratorCount: p.collaborators.length }))
    .sort((x, y) => y.collaboratorCount - x.collaboratorCount || x.name.localeCompare(y.name) || x.version.localeCompare(y.version))
    .slice(0, 10);

  return {
    totals: {
      packages: packages.length,
      accounts: packagesByAccount.size,
      botAccounts: [...packagesByAccount.keys()].filter(looksLikeBot).length,
      trusted: packages.filter((p) => p.trusted).length,
      provenance: packages.filter((p) => p.provenance).length,
      installScripts: packages.filter((p) => p.installScript).length,
      notFound,
      failed,
      nonRegistry: parsed.skipped.nonRegistry,
      bundled: parsed.skipped.bundled,
      invalid: parsed.skipped.invalid,
      mismatched: parsed.mismatched,
      unresolved: parsed.unresolved,
    },
    concentration: {
      maxPackagesPerAccount: counts.length ? Math.max(...counts) : 0,
      accountsWith10Plus: counts.filter((n) => n >= 10).length,
    },
    packages,
    topExposed,
    history,
    fixes: FIXES,
  };
}

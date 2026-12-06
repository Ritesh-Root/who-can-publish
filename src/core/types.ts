export type LockedPackage = { name: string; version: string; hasInstallScript: boolean };
export type ParsedLockfile = { packages: LockedPackage[]; skipped: { nonRegistry: number; bundled: number; invalid: number }; mismatched: number; unresolved: number };
export type VersionFacts = { name: string; version: string; publisher: string | null; trusted: boolean; provenance: boolean; installScript: boolean };
export type PublishRow = { name: string; version: string; publishedAt: string; publisher: string | null; trusted: boolean; provenance: boolean; installScript: boolean };
/** What the history SQL reports for one locked (name, version); `signalsFromFacts` turns it into signals. */
export type HistoryFact = {
  name: string;
  version: string;
  found: boolean; // the locked version has a stored row
  publisher: string | null; // from the locked row's first occurrence
  trusted: boolean;
  hasEarlier: boolean; // some other row of the name sorts before the locked row
  trustedBefore: boolean;
  publisherSeenBefore: boolean;
};
export type HistorySignal = { kind: 'trust-downgrade' | 'first-time-publisher'; name: string; version: string; publisher: string | null };
export type HistoryState = { status: 'ready'; signals: HistorySignal[]; unavailablePackages?: number } | { status: 'pending'; pendingPackages: number } | { status: 'unavailable' };

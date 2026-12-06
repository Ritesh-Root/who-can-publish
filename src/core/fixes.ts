// `setting` is the one npm/pnpm config line the fix needs; fixes that are a practice, not a setting, have none.
export type Fix = { id: string; title: string; detail: string; docsUrl: string; setting?: string };

export const FIXES: Fix[] = [
  {
    id: 'release-age-cooldown',
    title: 'Wait before adopting new releases',
    detail:
      'Hold back versions younger than a set age. npm: min-release-age in .npmrc (days; npm 11.10.0 or later). pnpm: minimumReleaseAge in pnpm-workspace.yaml (minutes; pnpm 10.16.0 or later). Renovate: minimumReleaseAge, a duration string such as "3 days".',
    docsUrl: 'https://pnpm.io/settings/dependency-resolution',
    setting: 'min-release-age',
  },
  {
    id: 'install-scripts',
    title: 'Control install scripts',
    detail:
      'Stop dependencies from running code at install time. npm: ignore-scripts=true (boolean) in .npmrc. pnpm: allowBuilds, a map in pnpm-workspace.yaml listing the packages allowed to run build scripts (replaces onlyBuiltDependencies; pnpm 10.26.0 or later).',
    docsUrl: 'https://pnpm.io/settings/build',
    setting: 'ignore-scripts=true',
  },
  {
    id: 'pnpm-trust-policy',
    title: 'Refuse trust downgrades (pnpm)',
    detail:
      'Set trustPolicy: no-downgrade in pnpm-workspace.yaml (pnpm 10.21.0 or later). Install fails when a version has weaker publishing evidence than an earlier version of the same package.',
    docsUrl: 'https://pnpm.io/supply-chain-security',
    setting: 'trustPolicy: no-downgrade',
  },
  {
    id: 'ask-trusted-publishing',
    title: 'Ask maintainers to use trusted publishing',
    detail:
      'Trusted publishing lets a package publish from a verified CI workflow instead of a long-lived token. For packages in your tree that do not use it, open an issue or pull request asking the maintainers to enable it.',
    docsUrl: 'https://docs.npmjs.com/trusted-publishers',
  },
  {
    id: 'review-lockfile-changes',
    title: 'Review lockfile changes on pull requests',
    detail:
      'Treat a lockfile diff as code. Read which packages and versions change, and pair review with the release-age cooldown (min-release-age in days for npm, minimumReleaseAge in minutes for pnpm) so new versions are not merged on day one.',
    docsUrl: 'https://docs.npmjs.com/cli/v11/using-npm/config',
  },
];

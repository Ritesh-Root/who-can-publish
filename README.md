# who-can-publish

Reads your npm lockfile and tells you how many npm accounts can publish code into your app, which locked versions were published through npm trusted publishing, and which packages run install scripts.

```
npx who-can-publish            # reads ./package-lock.json
npx who-can-publish path/to/package-lock.json
npx who-can-publish --json     # machine-readable output
```

Supports `package-lock.json` and `npm-shrinkwrap.json`, lockfile version 2 or 3. A version 1 lockfile is rejected: regenerate it with npm 7 or later. pnpm, yarn and bun lockfiles are not supported.

Exit codes: `0` ok, `2` bad input (missing file, too large, unsupported lockfile), `1` unexpected error.

## What the numbers mean

- **Accounts with publish rights.** The number of distinct npm accounts listed as collaborators on at least one registry package in your lockfile. An account counts once, however many packages it can publish. Accounts whose names look like automation are counted separately as bots. "Looks like a bot" is a name heuristic, not a fact from the registry.
- **Published via trusted publishing.** The locked versions that npm records as published from CI through OIDC, with the count and the percentage of all locked versions. A second line counts versions that carry provenance attestations. Trusted publishing says how one version was published. It says nothing about the package's code or its maintainers, and the registry does not tell us whether a package still accepts publish tokens.
- **Install scripts.** Packages in your lockfile that declare install scripts, which run on your machine and in your CI at install time.
- **Top packages by publisher accounts.** Among the packages not published via trusted publishing, the ones with the most accounts able to publish. These are the highest-exposure packages.
- **Concentration.** Counts only, for example "1 account can publish 29 of your packages". The report never names a ranking of accounts.
- **Skipped entries.** Dependencies that are not from the npm registry (git, file, link), bundled dependencies, and invalid entries are listed and left out of the counts.
- **Mismatched.** A warning when a lockfile entry's claimed name or version differs from its resolved tarball URL.
- **Fix list.** Concrete steps matching what the report found:
  - a release-age cooldown: npm `min-release-age`, pnpm `minimumReleaseAge`, Renovate `minimumReleaseAge`
  - install-script controls: npm `ignore-scripts`, pnpm `allowBuilds`
  - pnpm `trustPolicy: no-downgrade`
  - asking maintainers of high-exposure packages to adopt trusted publishing

The web report adds two history signals from stored publish history:

- **Trust downgrade.** The locked version was not published via trusted publishing, but an earlier version of the same package was.
- **First-time publisher.** The account that published the locked version had never published that package before.

Both show "pending" until the server's background backfill of that package's history has finished. The command line report prints "History signals: run on the web report" instead.

## Privacy

- The web page parses your lockfile in your browser. Only public `name@version` pairs and an install-script flag are sent to the server.
- Lockfiles are never uploaded or stored.
- Names that return 404 on the public registry (private or internal packages) are dropped. They are not logged and not stored.
- Maintainer emails are never stored, logged or shown.
- The server only calls `https://registry.npmjs.org`.
- The command line tool reads your lockfile locally and sends only public package names and versions to the npm registry.

## Releases

Version 0.0.1 was published by hand, so this tool reports it as not published via trusted publishing. Releases from 0.1.0 on are built and published by GitHub Actions through npm trusted publishing in staged mode. The owner approves each release with 2FA before it goes live.

## Self-hosting

You need Node 22.14 or later and a TimescaleDB 2.13+ database, for example on Tiger Cloud.

```
npm ci && npm run build
psql "$DATABASE_URL" -f db/schema.sql
node --env-file=.env dist/src/server/main.js
```

Put the settings in `.env`, which is gitignored. Keep secrets only there.

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. TLS is required: `sslmode` must be `require` or `verify-full`. |
| `ALLOWED_HOSTS` | Comma-separated `Host` header values the server answers to. |
| `PORT` | Port to listen on. |
| `BACKFILL_CONCURRENCY` | Parallel registry requests in the background backfill. Default 1. |

The server binds to 127.0.0.1. Run it behind a reverse proxy that terminates TLS.

API:

- `POST /api/report` with `{"packages":[{"name","version","hasInstallScript"}]}`. At most 1 MB and 5,000 items, 10 requests per minute per IP.
- `GET /api/trend`

## Development

```
npm run typecheck
npm test          # needs Node 22.18 or later (type stripping)
npm run build
```

## License

MIT. See `LICENSE`.

# who-can-publish

Reads your npm lockfile and tells you how many npm accounts can publish code into your app, which locked versions were published through npm trusted publishing, and which packages run install scripts.

```
npx who-can-publish            # reads ./package-lock.json
npx who-can-publish path/to/package-lock.json
npx who-can-publish path/to/project   # a directory reads its package-lock.json
npx who-can-publish --json     # machine-readable output
```

Needs Node 22.14 or later. Supports `package-lock.json` and, when you give its path explicitly, `npm-shrinkwrap.json`, lockfile version 2 or 3. With no argument, or a directory, only `package-lock.json` is read. A version 1 lockfile is rejected: regenerate it with npm 7 or later. pnpm, yarn and bun lockfiles are not supported.

Exit codes: `0` ok, `2` bad input (missing file, too large, unsupported lockfile), `1` unexpected error.

## What the numbers mean

- **Accounts with publish rights.** The number of distinct npm accounts listed as collaborators on at least one registry package in your lockfile. An account counts once, however many packages it can publish. Accounts whose names look like automation are counted separately as bots. "Looks like a bot" is a name heuristic, not a fact from the registry.
- **Published via trusted publishing.** The locked versions that npm records as published from CI through OIDC, with the count and the percentage of all locked versions. A second line counts versions that carry provenance attestations. Trusted publishing says how one version was published. It says nothing about the package's code or its maintainers, and the registry does not tell us whether a package still accepts publish tokens.
- **Install scripts.** Packages in your lockfile that declare install scripts, which run on your machine and in your CI at install time.
- **Top packages by publisher accounts.** Among the packages not published via trusted publishing, the ones with the most accounts able to publish. These are the highest-exposure packages.
- **Concentration.** Counts only, for example "1 account can publish 29 of your packages". The report never names a ranking of accounts.
- **Skipped entries.** Dependencies that are not from the npm registry (git, file, link), bundled dependencies, and invalid entries are counted, not listed, and left out of the account numbers.
- **Mismatched.** A warning when a lockfile entry's claimed name or version differs from its resolved tarball URL.
- **Entries without `resolved`.** npm omits the tarball URL when `omit-lockfile-registry-resolved` is set. Such entries cannot be checked against a registry URL, so their names are looked up on the public npm registry as written. The command line prints a warning with the count, and the web page shows it next to the privacy note. If one of them is a private package, its name was sent to the public registry.
- **Fix list.** A fixed list of 5 steps, the same for every report; it is not tailored to what the report found:
  - a release-age cooldown: npm `min-release-age`, pnpm `minimumReleaseAge`, Renovate `minimumReleaseAge`
  - install-script controls: npm `ignore-scripts`, pnpm `allowBuilds`
  - pnpm `trustPolicy: no-downgrade`
  - asking the maintainers of packages that do not use trusted publishing to adopt it
  - reviewing lockfile changes on pull requests, paired with the release-age cooldown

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

You need Node 22.14 or later (to run the server) and a TimescaleDB 2.13+ database, for example on Tiger Cloud.

```
npm ci && npm run build
node --env-file=.env dist/src/server/main.js
```

Before the first start, apply `db/schema.sql` to the database. Do not put the database password on a `psql` command line, where other users on the machine can read it. Use `~/.pgpass` (mode 600), or paste the file into your database provider's SQL console.

Put the settings in `.env`, which is gitignored, and run `chmod 600 .env`. Keep secrets only there.

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. TLS is required: `sslmode` must be `require` or `verify-full`. |
| `ALLOWED_HOSTS` | Comma-separated `Host` header values the server answers to. List the full public hostname, for example `who-can-publish.example.org`. Never use a wildcard. |
| `PORT` | Port to listen on. Default 8787. |
| `BACKFILL_CONCURRENCY` | Parallel registry requests in the background backfill. Default 1. |

The server binds to 127.0.0.1. Run it behind a reverse proxy that terminates TLS.

The server trusts only the last `X-Forwarded-For` hop, and only on connections from 127.0.0.1. The proxy must set that header to the client address and overwrite any value the client sent. With nginx:

```
proxy_set_header X-Forwarded-For $remote_addr;
```

Without this, the per-IP rate limit can be bypassed.

API:

- `POST /api/report` with `{"packages":[{"name","version","hasInstallScript"}]}`. At most 1 MB, 5,000 items and 50 distinct versions of any one package, 10 requests per minute per IP.
- `GET /api/trend`

## Development

Running the tests needs Node 22.18 or later, which runs TypeScript files directly. Running the CLI needs Node 22.14 or later.

```
npm run typecheck
npm test
npm run build
```

## License

MIT. See `LICENSE`.

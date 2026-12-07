<p align="center">
  <img src="docs/images/banner.jpg" alt="who-can-publish: 18 npm accounts can publish code into this app" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/who-can-publish"><img alt="npm version" src="https://img.shields.io/npm/v/who-can-publish?color=cb3837&labelColor=100f0d"></a>
  <a href="https://github.com/Ritesh-Root/who-can-publish/actions/workflows/ci.yml"><img alt="ci" src="https://github.com/Ritesh-Root/who-can-publish/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="node 22.14 or later" src="https://img.shields.io/badge/node-%E2%89%A522.14-ece4d3?labelColor=100f0d">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-ece4d3?labelColor=100f0d"></a>
</p>

# who-can-publish

Every package in your lockfile comes with a ring of keys: the npm accounts that can publish its next version. who-can-publish reads your `package-lock.json` and counts those accounts across all of your dependencies. It also shows which locked versions were published through npm trusted publishing and which packages run install scripts.

<p align="center">
  <img src="docs/images/terminal.svg" alt="npx who-can-publish run on this repository's own lockfile: 18 npm accounts can publish code into this app, 0 of 38 locked versions published via trusted publishing, 0 packages run install scripts" width="816">
</p>

## Try it

```
npx who-can-publish            # reads ./package-lock.json
npx who-can-publish path/to/package-lock.json
npx who-can-publish path/to/project   # a directory reads its package-lock.json
npx who-can-publish --json     # machine-readable output
```

Needs Node 22.14 or later. Supports `package-lock.json` and, when you give its path explicitly, `npm-shrinkwrap.json`, lockfile version 2 or 3. With no argument, or a directory, only `package-lock.json` is read. A version 1 lockfile is rejected: regenerate it with npm 7 or later. pnpm, yarn and bun lockfiles are not supported.

Exit codes: `0` ok, `2` bad input (missing file, too large, unsupported lockfile), `1` unexpected error.

## What it found on its own lockfile

This repository depends on 38 packages. Run on 2026-12-06:

| | |
| --- | --- |
| Locked packages | 38 |
| npm accounts that can publish at least one of them | **18** (1 looks like a bot) |
| Most packages one account can publish | 21 |
| Accounts that can each publish 10 or more | 7 |
| Locked versions published via trusted publishing | 0 of 38 |
| Packages that run install scripts | 0 |
| First-time-publisher signals (web report) | 21, found in 342 ms |

The 21 signals are `typescript@7.0.2` and its 20 `@typescript/typescript-<platform>` packages. 7.0.2 is the first `typescript` version published by the `microsoft1es` account; earlier versions came from three other accounts. It is the official TypeScript 7 release, so the signal marks a change of publishing account that is worth a look.

The web report shows the same run:

<table>
  <tr>
    <td width="50%"><img src="docs/images/report-accounts.png" alt="Web report: 18 npm accounts can publish code into this app, with one bar per account"></td>
    <td width="50%"><img src="docs/images/trend-chart.png" alt="Ecosystem chart: weekly share of versions published via trusted publishing, last 3 years"></td>
  </tr>
  <tr>
    <td>Accounts with publish rights, one bar per account</td>
    <td>Weekly share of versions published via trusted publishing, across every package in the database</td>
  </tr>
</table>

<details>
<summary>History panel: the 21 first-time-publisher signals</summary>
<br>
<img src="docs/images/report-history.png" alt="Web report history panel listing typescript@7.0.2 and its platform packages as first-time-publisher signals">
</details>

## Watch it

<p align="center">
  <a href="https://youtu.be/r887HeQ-wGE"><img src="docs/images/video-thumbnail.jpg" alt="Watch the 38-second walkthrough on YouTube" width="720"></a>
</p>

## How it works

```mermaid
flowchart LR
  L["package-lock.json"] --> P{"parsed on your machine"}
  P -->|CLI| R[("npm registry")]
  P -->|"web: name@version pairs + install-script flag"| S["who-can-publish server"]
  S --> R
  S -->|"publish history backfill"| H[("publishes hypertable<br/>Tiger Cloud")]
  H -->|"history signals, computed in SQL"| S
  H --> A[("trusted_weekly<br/>continuous aggregate")]
  A -->|"GET /api/trend"| C["ecosystem chart"]
  classDef ink fill:#100f0d,stroke:#3a352e,color:#ece4d3
  classDef key fill:#cb3837,stroke:#cb3837,color:#ece4d3
  class L,P,R,S,C ink
  class H,A key
```

- The CLI reads your lockfile and asks the npm registry who can publish each locked package. Nothing else leaves your machine.
- The web page does the parsing in your browser and sends only public `name@version` pairs and an install-script flag to the server, which asks the same registry questions.
- Publish history lives in a TimescaleDB hypertable, `publishes`, with one row per published npm version and 1-year chunks. The two history signals are computed in SQL next to the data, so no history rows travel to the server.
- The ecosystem chart reads `trusted_weekly`, a continuous aggregate that a refresh policy updates every hour, so a page load never scans `publishes`.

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

Version 0.1.0 was published by hand, so this tool reports it as not published via trusted publishing and without provenance. The release workflow in `.github/workflows/release.yml` runs when a `v*` tag is pushed: it builds and tests the package, then publishes it through npm trusted publishing in staged mode, and the owner approves each staged release with 2FA before it goes live. Releases after 0.1.0 are meant to go through that workflow.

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

Built solo during MLH Global Hack Week: Open Source Week, December 2026.

## License

MIT. See `LICENSE`.

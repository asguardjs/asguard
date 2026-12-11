# Security policy

## Supported versions

| Branch | Support |
|---|---|
| latest `v*` release tag | security fixes |
| `main` | security fixes land here first |

## Reporting a vulnerability

Do **not** open a public issue for security reports.

- **Public repository:** use GitHub's *private vulnerability reporting*
  (Security tab → "Report a vulnerability"). Reports stay private until a fix ships.
- **Before the repository is public:** email the address on the
  [org profile](https://github.com/triptip-org) or contact `@adidaslevy` directly.

You will get an acknowledgement within 7 days and a fix timeline within 30.

## Scope

In scope: injection (SQL, command, template), credential or connection-string
exposure through any response, log, or error path; authentication/authorization
boundary crossings (note: the admin API ships deliberately without auth —
consumer-mounted and documented; a finding must cross its stated boundary);
unsafe deserialization; secrets reachable from repository history.

Out of scope: denial of service, missing rate limits, outdated dependencies
(covered by Dependabot), theoretical hardening without an exploit path.

## Deployment notes for consumers

- The admin API (`GUARD_ADMIN_CONTROLLERS`) is operator-internal by design and
  ships **without authentication**. Mount it only behind your own authz, on an
  internal surface.
- Provider API keys flow only into SDK constructors; the library never logs
  them. Do not log your own wiring options.
- The Postgres schema name is allowlisted and quoted; connections use whatever
  sslmode your connection string specifies — set `verify-full` for hostile networks.

# @asguardjs/asguard-storage-pg — Postgres/pgvector stores via `createPgStores()`.

## Entry points

- `createPgStores()` — replaces the in-memory `StoresBundle` defaults; one
  factory, every option documented in this package's README.
- Per-store factories: `createPgAnchorStore`, `createPgDriftStore`,
  `createPgModeStore`, `createPgThresholdStore`, plus the pg verdict sink —
  compose them only when `createPgStores()` genuinely doesn't fit.
- `toPgVector` / `fromPgVector` / `assertUnitVector` — the pgvector boundary;
  `AsguardPgError` for typed failures; `ledger-read` backs the admin API's
  ledger queries.

## Traps

- **Two-container test matrix, both arms.** pgvector (`pgvector/pgvector:pg16`,
  port 5432, `ASGUARD_PG_TEST_URL`) proves the extension path; plain
  `postgres:17` (port 5433, `ASGUARD_PG_NOEXT_URL`) proves graceful degradation
  without pgvector. A change that only passes the pgvector arm is not done.
- Vectors are unit-normalized at the boundary — `assertUnitVector` is the gate;
  don't round-trip a non-normalized vector into the store.
- Connection strings come from the caller's URLs (or `ConfigService` in the
  consuming NestJS app), never from `process.env` reads in library code.

## Tests

`npm test -w @asguardjs/asguard-storage-pg` — skips loudly without the two
`ASGUARD_PG_*_URL` values; confirm skip counts before trusting green. Exact
container commands: root [AGENTS.md](../../AGENTS.md) → Dev loop.

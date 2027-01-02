# @asguardjs/asguard-storage-pg

> Postgres/pgvector storage for asguard — maps `node-postgres` onto asguard-core's five storage ports.

Core defines *what* the cascade needs (ports); this package supplies the *where*. It is the
reference storage plugin: the same semantics as core's in-memory reference, durably on five
Postgres tables, proven identical by the shared contract suite (below).

## What it implements

One factory, five ports, five tables — under the `asguard` schema (see [Schema](#schema)):
`AnchorStore` → `asguard_anchors`, `ModeStore` → `asguard_agent_modes`, `DriftStore` →
`asguard_drift`, `ThresholdStore` → `asguard_thresholds`, `VerdictSink` → `asguard_verdicts`:

| Port | Table | What lives there |
|---|---|---|
| `anchorStore` | `"asguard".asguard_anchors` | the anchor corpus: 768-dim `vector` embeddings, version-stamped |
| `modeStore` | `"asguard".asguard_agent_modes` | per-agent `shadow`/`enforce`/`disabled` overrides (CHECK-pinned) |
| `driftStore` | `"asguard".asguard_drift` | per-identity deflect streaks and block windows |
| `thresholdStore` | `"asguard".asguard_thresholds` | per-agent judge bands pinned over the config globals |
| `verdictSink` | `"asguard".asguard_verdicts` | the telemetry ledger — one row per verdict |

The DDL is exported (`ANCHORS_DDL`, `VERDICTS_DDL`, …) because a consumer embedding asguard
into its own migration system needs the exact statements — copying them into a migration
file forks the schema, and the schema of record would then live in two places. Provisioning
is idempotent (`IF NOT EXISTS` throughout): re-running it over a provisioned database is a
no-op, not an error.

## Configuration

One call configures everything — `createPgStores(deps, opts?)` → `PgStores`.

**`deps` — where the connection comes from (pick one shape):**

| Shape | What you get |
|---|---|
| `{ connectionString }` | The factory builds the `Pool` and owns it: built with `statement_timeout: 5000`, ended by `close()`. A string that is absent, not a string, or blank after trimming throws `MISSING_CREDENTIALS` at construction — the one boot throw. |
| `{ pool }` | Your `Pool`, used exactly as given: never configured, never ended — `close()` resolves and leaves it open, because you may share it with other code. |

**`opts` — every field optional:**

| Option | Default | Effect |
|---|---|---|
| `schema` | `"asguard"` | The schema the five tables live under — see [Schema](#schema). Must match `/^[A-Za-z_][A-Za-z0-9_]*$/` (it is interpolated into statement text); anything else throws a plain `Error` at construction, before any connection is opened. |
| `telemetry` | `true` | The verdicts ledger. `false` withholds it entirely — no `asguard_verdicts` table, no index, and the sink becomes a quiet no-op (writes resolve, land nowhere, log nothing). It is the only table the opt-out withholds: `asguard_thresholds` provisions regardless, because a pinned band is configuration, not telemetry. The opt-out is still visible: one boot line says calibration data will not accumulate. |
| `logger` | quiet | Receives the boot-time provisioning failure (and the telemetry opt-out line). Absent → a quiet logger swallows them silently — **pass `console` in production**. |
| `defaultMode` | `"shadow"` | Mode fallback for agents with no stored override — core's ship-state. |
| `anchorFilter` | — | `{ modelVersion?, corpusVersion? }` — narrows every anchor `load` to the versions your legs expect; wrong-version rows stay unread in SQL. |

**The returned `PgStores`** — the five port stores of [What it
implements](#what-it-implements), plus:

| Member | What it does |
|---|---|
| `info` | `{ kind: "pg", host, port, database, schema }` — where the data lives, derived at construction. No user, no password — absent by shape, not redacted, so it is safe to print, log or serialize. |
| `provision()` | Re-runs the DDL idempotently and **reports**: `{ ok: true }` or `{ ok: false, error }`. Never throws, never logs. Provisioning already ran at construction, so this is the check-and-retry handle. |
| `runRetention({ verdictsDays = 30 })` | Deletes verdicts older than the window, returns `{ deleted }`. You schedule it; the bundle carries it. `verdictsDays` must be a positive integer (≥ 1) — anything else throws before any pool access. |
| `close()` | Ends the pool — but only a pool the factory created; an injected pool stays open. |

A configured example — custom schema, telemetry off, failures visible:

```typescript
// DATABASE_URL=postgres://user:pass@db.internal/mydb
const stores = await createPgStores(
  { connectionString: process.env.DATABASE_URL },
  { schema: "myapp_asguard", telemetry: false, logger: console },
);

// where the tables land:
//   "myapp_asguard".asguard_anchors      "myapp_asguard".asguard_agent_modes
//   "myapp_asguard".asguard_drift        "myapp_asguard".asguard_thresholds
//   (no asguard_verdicts: telemetry is off)
console.log(stores.info);
// { kind: 'pg', host: 'db.internal', port: 5432, database: 'mydb', schema: 'myapp_asguard' }
// (port 5432 is pg's default — the URL omitted one)
```

## Schema

The six tables live under a **dedicated schema — `"asguard"` by default — and never in
`public`**. Provisioning starts with `CREATE SCHEMA IF NOT EXISTS "asguard"` and every
statement this package runs (the DDL, all six stores' SQL, retention's DELETE) is
schema-qualified, so asguard's tables coexist with your own under one schema and nothing in
`public` is ever touched. Name your own with the `schema` option:

```typescript
const stores = await createPgStores({ connectionString }, { schema: "myapp_asguard" });
```

The name must be a plain identifier (`/^[A-Za-z_][A-Za-z0-9_]*$/`, because it is interpolated
into statement text — identifiers cannot be query parameters). Anything else throws a plain
`Error` at construction, before any connection is opened: it is a configuration error, not a
transport failure, and it is never a new `AsguardPgError` code. A consumer with a custom
schema builds its migration statements from the same functions the constants come from
(`anchorsDdl("myapp_asguard")`, `verdictsDdl(…)`, …) — `ANCHORS_DDL` and friends are those
statements for the default schema.

Two `asguard_verdicts` columns arrived after the frozen CREATE: `v2_p real` and `v2_band text`
are the judge-pair twin's raw probability and its band — telemetry for a calibration fit, never
a verdict. Provisioning adds them with `ADD COLUMN IF NOT EXISTS` statements that run after the
CREATE (the same additive contract as `embed_model` and `session_id`), so a table an earlier
boot made gains them with its rows standing, and a verdict whose pipeline ran no v2 twin reads
NULL — which is what tells a calibration fit to skip it.

`asguard_thresholds` is the fifth table, and the one the thresholds API writes: four columns —
`agent text PRIMARY KEY`, `llm_allow real NOT NULL`, `llm_block real NOT NULL`,
`updated_at timestamptz NOT NULL DEFAULT now()`. One row per pinned agent; no row is the
normal state (the config globals band the check), and a removed row leaves no tombstone, so
the same agent is settable again. The table CHECK-pins what the API validates — both bands
inside [0, 1] with the allow band strictly above the block band — because psql and a
migration are writers too, and they are the one inlet the API's own validation never sees.
Provisioning creates it with `CREATE TABLE IF NOT EXISTS`
inside the same `provisionStores` walk as anchors, modes and drift — **always, never
telemetry-gated**: a pinned band is configuration, not calibration data, so a `telemetry:
false` boot still carries the store. A database an earlier boot provisioned gains the table
on its next boot — the same additive contract as the verdicts columns above, every statement
idempotent, so nothing already there is touched.

## Quick start

**The one-liner** — installed this package, `createAsguard` accepts the connection
config itself: it builds, provisions and wires the bundle, and keeps the handle
(`stores.info`, `provision()`, …) available on the wiring:

```typescript
const guard = await createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "A travel-planning assistant. …",
  anchors: { /* cluster → family + examples */ },
  pg: { connectionString: process.env.DATABASE_URL },   // or { pool: yourPool }
});
```

**The two-call shape** — when you want the bundle's handle up front (consumer-
scheduled retention, custom schema, telemetry off):

```typescript
import { createAsguard } from "@asguardjs/asguard";
import { createPgStores } from "@asguardjs/asguard-storage-pg";

const stores = await createPgStores({ connectionString: process.env.DATABASE_URL });

const guard = await createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "A travel-planning assistant. …",
  anchors: { /* cluster → family + examples */ },
  stores,                    // storage plugs in like any other adapter
});

// `stores.provision()` / `stores.runRetention()` / `stores.close()` stay yours to call.
```

Every option, the pool-ownership rule and the full `PgStores` surface:
[Configuration](#configuration). Telemetry has a deeper write-up under
[its own heading](#telemetry-the-verdicts-ledger-and-opting-out).

Passing a full bundle is the common shape, but `createAsguard` takes the bundle one field at
a time (`stores?: Partial<StoresBundle>`), so `stores: { verdictSink: stores.verdictSink }`
puts just the ledger on Postgres and keeps the in-memory reference for the rest. Anchors are
seeded through whatever `anchorStore` is wired: with this package, `createAsguard` writes your
anchor examples into `asguard_anchors` (under `${cluster}:${utterance}` ids) the first time it
arms. That seeding makes **live** storage calls, and it rejects if the store is unreachable —
`createAsguard` resolving is not proof the database answered. If you must boot while the
database is down, check `provision().ok` first, or catch the rejection from your first
`guard.check` / seeding tick and retry: seeding refuses to succeed silently, because a guard
that armed with zero anchors would abstain in ways that look like enforcement. Compose-your-own
wiring (`createTopicGuard` + the legs) takes the same bundle from
`@asguardjs/asguard-core` — see [core's README](../core/README.md).

## Boot never fails: the provisioning contract

`createPgStores` provisions the schema at construction, and a provisioning failure never
aborts boot — a database that is down, mid-migration, or missing pgvector is a normal state
you will fix and retry, not a reason to refuse to start. What you get instead:

- the factory still resolves, with the full store bundle;
- the returned `provision()` re-runs the DDL idempotently and **reports** the status —
  `{ ok: true }` or `{ ok: false, error }` (the raw pg message, verbatim). It never throws
  and never logs;
- the per-operation stores surface whatever is actually wrong when they are used, as a typed
  `AsguardPgError` — the moment an operator is looking at the right thing.

That contract covers **construction and provisioning** — the factory's own work. Anchor
seeding is the deliberate exception: once the guard arms, `createAsguard` writes your anchor
examples through the real `anchorStore`, and that path fails loudly — it logs
`asguard seeding failed` and rethrows, so a consumer whose database is down sees the error
rather than a guard that booted with zero anchors and abstained in ways that look like
enforcement (see [Quick start](#quick-start) above).

**Provisioning failures are silent unless you pass a logger.** With no `logger` option the
factory's boot-time failure line goes to a quiet logger and you will see nothing at all:

```typescript
// production shape: the failure is logged, and `provision()` still tells you the status
const stores = await createPgStores({ connectionString }, { logger: console });
if (!(await stores.provision()).ok) { /* alert, retry, back off — your call */ }
```

A server without the pgvector extension is the provisioning failure you will actually hit:
the `vector(768)` columns cannot be created without it, `CREATE EXTENSION` only *loads* an
extension that is installed server-wide, and the provisioner reports the pg message (it names
`vector`) rather than throwing. Install the extension on the server — use the
`pgvector/pgvector` image — it is a deployment step, never something DDL can do.

## Telemetry: the verdicts ledger, and opting out

`telemetry` defaults to **on**: `asguard_verdicts` is provisioned and every verdict lands as
one row. `telemetry: false` withholds the ledger entirely — no table, no index, no rows, and
the sink becomes a quiet no-op (writes resolve, land nowhere, log nothing). The opt-out's
intent is silence, so the no-op is deliberate rather than a thrower that would spam
`logger.error` per message through the orchestrator's sink-failure path.

The opt-out is not mute at boot, though: with a `logger` passed, construction logs **one**
line — `asguard storage-pg: telemetry disabled — verdicts are not stored, calibration data
will not accumulate` — and never again, so a chosen silence is distinguishable from a broken
sink when no calibration data shows up. No `logger`, no line, per the rule above.

The ledger stores what the cascade produced, never what the user said: there is no content
column. Band fields, actions, latencies, reasons and the derived embedding are all there;
message text is not, so calibration analysis never reads utterances. And the ledger is
readable, not just writable — [Reading the ledger](#reading-the-ledger-ledgerstats-recentverdicts-and-judgepairrows)
is the stats + recent-feed surface the calibration view is built on.

One asymmetry worth knowing: **the sink's embedding is not norm-checked.** The anchor path
asserts dims and unit length *before* SQL because a misconfigured provider there silently
corrupts scoring; the ledger is telemetry, and telemetry must never block a verdict, so its
embedding gets no guard — the `vector(768)` column still rejects wrong dimensions, and a
non-normalized vector is stored as-is for later analysis. Best-effort end to end: the sink
*does* throw a typed `AsguardPgError` on a real pg failure, but core's orchestrator treats
telemetry as fire-and-forget (the write is dropped with a `logger.error`, the verdict is
unaffected), and nothing in this package rejects a write over a bad embedding.

## Reading the ledger: `ledgerStats`, `recentVerdicts` and `judgePairRows`

The ledger's read side lives here, next to its writer — the same schema knowledge (qualified
names, the pinned column list), the same parameterized posture, and no raw SQL in the
playground or any other consumer:

```typescript
import { ledgerStats, recentVerdicts } from "@asguardjs/asguard-storage-pg";

const stats = await ledgerStats({ connectionString: process.env.DATABASE_URL });
// {
//   total, allowed, deflected, ambiguous,
//   failedOpen,                                  // turns that went out UNEXAMINED
//   byLeg: { "embed-text": 12, … },
//   byModality: { image: { total, embedPass, embedAmbiguous, embedBlock, failedOpen }, … },
// }
const rows = await recentVerdicts({ pool }, { schema: "myapp_asguard", limit: 20 });
```

### Two counts worth reading together

`failedOpen` is how many verdicts exist only because the guard **could not evaluate** — a
port was down, timed out, or answered garbage. It is not `flagged`: flagged means "allowed
despite a signal that would have deflected", which an allow the guard *earned* can also be.
`failed_open` is its own column, arriving by the same additive `ALTER` as `embed_model`,
and pre-column rows read `NULL` rather than `false` — they are not "known not to have
failed open", they are "from before anyone asked".

`byModality` is the band distribution per modality. **A nonzero `embedBlock` on a non-text
modality is a false deflection waiting to be found**: the embed thresholds were fitted on
typed messages, and the bench's `judge-rows` excludes every non-text row, so the fit has
never seen a caption. Read it before you refit anything — if captions band ambiguous and
pass almost always, there is nothing to fix.

Both reach the playground's `/ledger` and the NestJS admin `GET /ledger`.

`ledgerStats` is the calibration view, **bucketed on the effective action** —
`COALESCE(original_action, action)`. In shadow (the ship state, and the posture dogfooding
runs in) the orchestrator never writes a deflection: a would-have-redirect lands as
`action = 'allow'` with the intent preserved in `original_action`, so bucketing the literal
column would read a shadow ledger as 100% allowed and leave `deflected` empty — useless
exactly where the calibration view matters most. `allowed` counts effective `'allow'`,
`deflected` counts effective `'redirect'` or `'block'` (shadow rows included, by what they
would have done), and `ambiguous` counts `embed_band = 'ambiguous'` — a band measure that
**overlaps** the other two, never a third exclusive pile. `total` is `count(*)`, not a sum of
the buckets; `byLeg` is one entry per leg that has written at least once.

`recentVerdicts` is the feed: `limit` rows (default 10), newest first, each reporting the
effective `action` with the raw `originalAction` beside it so a caller can tell a rewritten
deflection from a literal one — `id`, `ts`, `agent`, `identityKey`, `action`, `originalAction`,
`leg`, `flagged`, `embedBand`, `decisionsP`, `latencyMs`, `sessionId`. Twelve fields, none of
them raw text: the read surface never selects `reason` either, because a scripted reason is
still free text a calibration summary does not need. Passing `sessionId` scopes the feed to
one chat session; absent, it reads the whole feed.

`judgePairRows` is the fit's inlet — the same ledger projected down to the nine fields a judge
fit reads (`JudgePairRow`: `ts`, `agent`, `modality`, the effective `action`, `leg`, `flagged`,
`confidence`, `decisionsBand`, `v2P`), none of them raw text. The projection exists because the
labeler, not the query, decides what a row means: a row whose pipeline ran no v2 twin still
comes back with `v2P` NULL, so the fit can count what it skipped. `sinceTs` and `limit` are both
optional, and an **absent `limit` is unbounded on purpose** — a fit that asked for the ledger
must not silently read only its newest rows. A huge ledger is yours to bound: pass a `limit` (or
a `sinceTs` window) yourself rather than discovering the fit's cost at run time.

All three take the same `deps` shape as `createPgStores` (`{ connectionString }` or `{ pool }`) —
a connection string means a short-lived pool built for the call and ended in `finally`, an
injected pool is used as given and never ended — and both guard their arguments **before the
pool is touched**: the schema through the same plain-identifier check, `limit` as a
non-negative integer. A bad value throws a plain `Error` naming it rather than dying inside pg
and arriving mislabeled as a transport failure; pool errors surface as `PG_UNREACHABLE` with
the original error as `cause`. There is deliberately no `MISSING_CREDENTIALS` here — that code
is a boot-time contract, and a one-shot read has no boot.

Nothing here writes: the sink stays the ledger's only writer, and every column these
statements name already exists in the frozen DDL — no migration, no new table. Two honest
edges: `ledgerStats` runs its aggregates and its `GROUP BY leg` as two statements with no
snapshot, so a retention delete landing between them can tear the view by a few rows (a
telemetry summary tolerates that; taking a transaction would cost every caller one it does
not need), and both statements scan the whole ledger — fine at dogfooding scale, something to
index or snapshot past it. A session-scoped feed is the one exception: `(session_id, ts DESC)`
is indexed, so the `sessionId` filter is not a scan of rows it is about to drop.

## Dimensions are pinned at 768

`asguard_anchors.embedding` is `vector(768)` and the store asserts it before any SQL: a row
whose vector is not 768-dim throws `DIMENSION_MISMATCH` (naming the row's `modelVersion` and
both counts), and a vector further than 0.05 from unit length throws `NON_UNIT_VECTOR`.
768 is the pin for the default encoder, `gemini-embedding-001@768/CLASSIFICATION`.

Switching embedding models is a schema decision, not a silent mix: a different dimensionality
needs a different column, and a different model at the same dimensionality still produces
vectors an existing corpus cannot be scored against. Re-embed the corpus, then change the
pin. Until you do, `anchorFilter: { modelVersion, corpusVersion }` narrows every `load` to
the versions your legs expect — the wrong-version rows stay unread in SQL rather than being
filtered out in JS after the fact.

The ledger carries the same assumption with none of the guards: `asguard_verdicts.embedding`
is `vector(768)` with **no `model_version` column beside it** (the DDL is frozen), so a stored
verdict embedding cannot say which encoder wrote it — the ledger's single-encoder assumption
is exactly the anchor pin, and it is on the operator to keep it. Swapping encoders therefore
mixes geometries in the ledger: the new vectors sit beside the old ones with nothing in the
schema to separate them, and any future similarity work over the column reads both at once.
Clearing the ledger when you swap is the recovery today; giving verdict embeddings their own
provenance is a schema migration this package deliberately does not have yet.

## Retention: you schedule it, the bundle carries it

Telemetry has a lifetime; nothing in this package owns a timer. Delete on your own clock —
a cron tick, a k8s CronJob, whatever owns time in your deployment:

```typescript
const { deleted } = await stores.runRetention({ verdictsDays: 30 }); // 30 is the default
// or standalone, on a pool you already have:
import { runRetention } from "@asguardjs/asguard-storage-pg";
const { deleted } = await runRetention(pool, { verdictsDays: 30 });
```

One parameterized DELETE by `ts` (the ledger's `ts` index), counting what it removed. The
comparison is strictly `<`, so a row exactly `verdictsDays` old survives — a daily job at the
default leaves each verdict a full thirtieth day.

The window is validated **before** the pool is touched: `verdictsDays` must be a positive
integer, minimum window 1 day — anything else (a fraction, `0`, a negative value) throws a
plain `Error` naming the value, because a window below one day would match the whole ledger
and this is the package's only irreversible delete.

## Local development

The pg suites skip loudly without a database — `npm test` stays green and prints the exact
one-liner it wanted. To run them for real:

```bash
# the pgvector image (extension installed server-wide) — everything but the missing-extension case
docker run -d -e POSTGRES_PASSWORD=asguard -p 5432:5432 pgvector/pgvector:pg16
export ASGUARD_PG_TEST_URL="postgres://postgres:asguard@localhost:5432/postgres"

# plain postgres, no extension — for the "missing pgvector" provisioning case
docker run -d -e POSTGRES_PASSWORD=asguard -p 5434:5432 postgres:17
export ASGUARD_PG_NOEXT_URL="postgres://postgres:asguard@localhost:5434/postgres"

npm test
```

Unset vars are genuine skips, never silent passes: the skip line goes to stdout, and the
missing-extension case reports itself as skipped, not green. CI runs both servers — a
`pgvector/pgvector:pg16` service and a plain `postgres:17` — so every pg case, including the
missing-extension one, executes on every PR and every push to `main`.

**One shell gotcha:** `PGSSLMODE` exported in your environment (say `verify-ca` for some
other project) is honored by `node-postgres` and breaks these non-SSL connections — the
client tries TLS against a server that has none and every pg case fails with "The server
does not support SSL connections". Prefix the run with `PGSSLMODE=disable npm test` (or
unset the variable) and the suites connect.

## Plugin contract: how another backend proves itself

The storage ports are the contract, and this package is one implementation of them — not the
definition of them. A `@asguardjs/asguard-storage-redis` (or anything else) becomes a
drop-in storage plugin the same way this package did:

1. **Result shapes, not internals.** Expose a `StoresBundle` — the five ports, returning
   core's own types (`AnchorRow`, `GuardMode`, `StoredBands`, …). Nothing about pg leaks
   through the port: a consumer that swaps `createPgStores` for your factory compiles unchanged.
2. **The conformance suite is the proof.** `test/contract-suite.ts` in this package exports
   `defineStoreContract(name, make)` and `defineAnchorFilterContract(name, make)`. Hand `make`
   a fresh bundle and the same cases run against your backend that run against pg and against
   core's memory reference: dedupe-by-id upserts, synthesized `anchor-N` ids (including the
   collision case), modality filtering, mode fallback, block-window expiry, sink resolution.
   Green here means interchangeable — that is the whole point of the suite.
3. **The same posture.** Failures are typed (`AsguardPgError` here, your ladder there),
   thrown from the store and failed open by the core; provisioning reports instead of
   throwing; nothing retries silently and no user content is persisted.

The memory arm (`test/memory-arm.test.ts`) runs the suite with no database at all — it is
both the reference proof and the executable spec of what "a store" means in asguard.

## Distance semantics: cosine is pinned

There is no ANN query and no ANN index in this package: `AnchorStore` is load/upsert/remove,
and centroids are derived in core (cosine scoring in JS over the loaded corpus). Cosine
distance — pgvector's `<=>` operator — is the **pinned** semantics for any future push-down,
and it is only correct on unit vectors: normalized, `<=>` is `1 − cosine similarity`, i.e.
`1 − dot product`, which is exactly the identity core's margin math assumes. That is why the
anchor store asserts unit length instead of re-normalizing (a silent re-normalization would
change what a consumer thinks it stored), and why a future `ORDER BY embedding <=> $1` over
this schema would score identically to today's in-JS cosine without a data migration.

## Surface

- `createPgStores(deps, opts?)` → `PgStores` — the `StoresBundle` plus `info`, `provision()`,
  `runRetention(opts?)`, `close()`. `deps` is `{ connectionString }` or `{ pool }`; `opts`
  is `schema`, `telemetry`, `logger`, `defaultMode`, `anchorFilter`.
- `info: PgStorageInfo` — where the data lives, as data: `{ kind: "pg", host, port, database,
  schema }`, derived at construction from the connection string (port defaults to 5432 when
  the URL omits one, query strings like `?sslmode=disable` land in no field) and the resolved
  schema; with an injected pool, the pool's own config is described instead. There is no user
  and no password field — not redacted, absent — so the object is safe to print, log or
  serialize (`JSON.stringify(info)` is pinned by a test), which is what makes the
  `@asguardjs/asguard` config art able to render it.
- `runRetention(pool, opts?)` — the standalone retention job the factory's method delegates
  to; `opts` is `verdictsDays` and `schema`.
- `provisionStores` / `provisionAnchors` / `provisionModes` / `provisionDrift` /
  `provisionThresholds` / `provisionVerdicts` — the provisioners; `ProvisionResult` is
  `{ ok: true } | { ok: false; error }`.
- `ANCHORS_DDL`, `ANCHORS_INDEX_DDL`, `MODES_DDL`, `DRIFT_DDL`, `THRESHOLDS_DDL`, `VERDICTS_DDL`,
  `VERDICTS_TS_INDEX_DDL`, `VERDICTS_SESSION_TS_INDEX_DDL`, `VECTOR_EXTENSION_DDL` — the
  schema of record for the default `"asguard"` schema, for migration systems. `anchorsDdl` /
  `anchorsIndexDdl` / `modesDdl` / `driftDdl` / `thresholdsDdl` / `verdictsDdl` /
  `verdictsTsIndexDdl` / `verdictsSessionTsIndexDdl` / `createSchemaDdl` build the same
  statements for a custom schema (plus `verdictsV2PColumnDdl` / `verdictsV2BandColumnDdl`, the
  additive judge-pair columns); `DEFAULT_PG_SCHEMA` is that default.
- `ledgerStats(deps, opts?)` → `LedgerSummary` (`total`, `allowed`, `deflected`, `ambiguous`,
  `byLeg`), `recentVerdicts(deps, opts?)` → `LedgerRow[]`, and `judgePairRows(deps, opts?)` →
  `JudgePairRow[]` — the read surface
  ([above](#reading-the-ledger-ledgerstats-recentverdicts-and-judgepairrows)); `opts` is
  `schema` (plus `limit` on the feed, `sinceTs`/`limit` on the pair rows), `LedgerStatsOpts` /
  `RecentVerdictsOpts` / `JudgePairRowsOpts` are the option types.
- `createPgAnchorStore` / `createPgModeStore` / `createPgDriftStore` / `createPgThresholdStore` /
  `createPgVerdictSink` —
  the individual stores, if you assemble the bundle yourself (`PgSinkInput` is the sink's
  widened input: band fields, `embedding`, `messageId`, `lang`; the threshold store takes
  `{ schema }` only and reads the pool you hand it).
- `toPgVector` / `fromPgVector` / `assertUnitVector` — the pgvector text literal round trip
  and the unit-norm guard.
- `AsguardPgError` — the only error this package throws. The taxonomy is a closed five-code
  set: `MISSING_CREDENTIALS` (thrown at boot), `DIMENSION_MISMATCH` and `NON_UNIT_VECTOR`
  (thrown by the guards, before any SQL), `PG_UNREACHABLE` (pool errors on any store path,
  the original error preserved as `cause`), and `PGVECTOR_MISSING` (reserved for a missing
  extension — today the provisioner reports the raw pg message, which names `vector`,
  instead of mapping it to a code). Stores never swallow and never retry.

Node ≥ 22. Depends on `pg` and `@asguardjs/asguard-core` — types and the port shapes only;
the core still has zero runtime dependencies.

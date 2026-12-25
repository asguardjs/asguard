# Changelog

All notable changes to the asguard packages are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); the packages
version together (Monorepo-wide versions, semver).

## [0.2.2] — 2026-12-25

First content release since the public debut: the observability verdict feed
gains row identity and session scoping, and the repository grows AGENTS.md
guidance files for contributors and coding agents.

### Added

- storage-pg: rows in the recent-verdicts feed carry the row's identity `id`; `recentVerdicts` accepts a session filter.
- nestjs: `LedgerRowDto` / `VerdictRecordDto` carry `id` (the feed's twelve fields, PK first); `GET /internal/guard/observability/verdicts` takes `?sessionId=` to scope the feed to one chat session.

### Changed

- Repo guidance: `AGENTS.md` files added at the root and in every package (working rules, per-package entry points and traps). The tag-push release-notes workflow lands with this cycle.

## [0.2.1] - 2026-12-23

No functional changes — this release validates the npm trusted-publisher
configuration from GitHub Actions (OIDC). 0.2.0 remains the public debut.

## [0.2.0] — 2026-12-22

First public release. The packages move from GitHub Packages — `@triptip-org/asguard-*`,
which freezes at the last private 0.1.x line — to npmjs as `@asguardjs/asguard-*`.
A scope rename only: APIs, exports, and the tiered cascade are unchanged. Versions
step to 0.2.0 across all twelve packages to mark the public debut.

### Changed

- core: `thresholdsByAgent` is now consulted — per-agent threshold overrides resolve per check at the orchestrator seam; the embed-leg verdict cache keys on the score thresholds so distinct banding can never share a cached verdict.
- nestjs: the admin API threads the configured pg schema into every ledger read (custom-schema deployments: verdict reads and promote now hit the right schema).
- nestjs: `GuardLeg.evaluate` accepts an optional context (thresholds view) — existing leg implementations keep conforming.

### Added — `@asguardjs/asguard`

- **Playground** — `npx asguard-playground`: an interactive REPL that arms the
  cascade and prints verdict boxes (action, leg, confidence, bands, shadow
  intent) per message. `--mock` runs a toy classifier with no key and no
  network; `/mode`, `/scope`, `/anchors` commands for live experimentation.
  Works with the real Gemini judge when `GEMINI_API_KEY` is set. The demo
  assistant answers allowed messages so you can assess replies, not just
  verdicts: scope-prompted under enforce, a bare helpful assistant under
  shadow (the verdict box alone shows what the guard would do — the scope
  must not leak into the shadow counterfactual); enforce mode substitutes
  the scripted deflection.
  Tuning aids:
  `/why` plain-language verdict explanations, `/drift` + `/stats` session
  views, anchors-file loading, and **`/export`** — writes the tuned config as
  JSON in `createAsguard()` shape, ready to port into your service. Auto-falls
  back to mock mode when no key is present.

- **`/ledger` + `/verdicts [n]`** — the persistent calibration view in the
  playground: the ledger's buckets (total / allowed / deflected, with
  `ambiguous` as a band measure that overlaps them) plus the per-leg split,
  then the `n` newest rows newest-first (`ts · agent · action · leg · band ·
  flagged`) — effective actions, no message text. The reads go through
  storage-pg's new read surface over the wired store, fed by `pgDeps` — the
  connection config the wiring result now hands back (`--pg` only; an
  in-memory session prints that it keeps no ledger). A `--pg` session now also
  stamps every ledger row with the message embedding — derived through the
  same hoisted embedding port the fast path uses, so the ledger stays one
  geometry — and a coarse `lang` tag (script-range bucket, `latn` default),
  which is the input Arc B's mining loop consumes.
- **Embed/judge budgets from the environment** — `ASGUARD_EMBED_MS` /
  `ASGUARD_DECISIONS_MS` override the playground's 2000/1500ms embed and judge
  budgets, for slow links: a live `--pg` session whose provider latency outspends
  the fixed embed budget failed the leg open (allow + flagged, confidence 0.00)
  with no knob to turn. Positive integers only — garbage, zero, negative or
  partial input falls back to the defaults.
- **The simple front door**: `createAsguard({ apiKey, scope, anchors, mode })` — one async
  call arms the full cascade with Gemini providers, in-memory stores, console
  telemetry and shadow-mode defaults. Compose-your-own remains available via
  `@asguardjs/asguard-core`.
- **`stores`** — optional per-field storage override on `createAsguard`
  (`anchorStore` / `modeStore` / `driftStore` / `verdictSink`, e.g.
  `createPgStores()` from `@asguardjs/asguard-storage-pg`). Unset fields
  keep core's in-memory reference; anchors seed through whatever store is
  wired.
- **Durable playground state** — `npx asguard-playground --pg <url>` (or
  `ASGUARD_PG_URL`) persists anchors, verdicts, drift and `/mode` flips through
  the storage plugin; the banner names the backend, `--mock` wins, and a
  database that is down falls back to in-memory with the banner saying so —
  the REPL never refuses to boot over storage.
- **`createAsguard({ pg })`** — the plug-n-play one-liner: pass `{ connectionString }`
  (or an injected `{ pool }`) and the umbrella builds, provisions and wires the
  storage bundle itself, with the arm-time configuration box naming the database
  (`pg` is mutually exclusive with `stores`, which still takes a ready bundle —
  or a `Partial<StoresBundle>` for field-by-field wiring).
- **Rendered configuration at arm time** — the effective-configuration printout
  (`createAsguard`, and the playground on every `/mode` `/scope` `/anchors`
  re-arm) is a bordered, color-coded box instead of a raw JSON dump: mode,
  scope, anchors with example counts, thresholds (τ pass/block, margin, judge
  bands), timeouts and the three judge questions, word-wrapped inside the
  frame — plus a `storage` row when pg is wired (`createAsguard({ storage })`,
  the playground's `--pg` pass it `info`: host, port, database, schema, and no
  credential by shape); absent, the memory rendering is unchanged. Colors
  appear only when stderr is a TTY and `NO_COLOR` is unset; the
  machine-readable config stays on `wiring.config` and the playground's
  `/export`.
- **`packs`** — starter anchor packs on `createAsguard`
  (`AsguardAnchorPack[]`, composed with your `anchors` into one corpus): rows
  namespaced `pack:cluster` and stamped with the composed corpus version, a
  pack bump re-embedding only its diff, retired pack rows swept by version and
  your own anchors never touched — so an unchanged boot embeds nothing. Seeding
  is **upsert-first**: a pack's new rows are written before its stale ones are
  swept, so a mid-seed failure leaves the old rows live (fail-safe, like the
  rest of the cascade) and the retry is idempotent — the ids
  (`pack:cluster:utterance`) are stable. Composition warnings (a generic-only
  install, or a pack that composes to no `out` clusters) are logged, never
  swallowed.
- **`createAsguardWiring(options)`** — the same arm as `createAsguard`, with the wiring
  kept: it returns `{ guard, wiring, stores? }` instead of the guard alone (`stores` is
  present only when `pg` built the bundle — its `close()` is the sanctioned pool teardown).
  `createAsguard` now delegates to it and its public return is unchanged. The pg path also
  gains two options on `AsguardOptions`: `telemetry: false` (withhold the verdicts ledger)
  and `schema` (which schema the four tables live under), both forwarded verbatim to the
  lazy `createPgStores` call — the one-liner can finally reach them.
- **The wiring hands back the admin handles** — `AsguardWiringResult.stores` is now ALWAYS
  present (the bundle THIS guard armed with, whichever boot path built it: the pg bundle, a
  consumer-passed `stores` merged over the in-memory defaults, or the memory defaults alone —
  `close()` stays the caller's), and `AsguardWiring` gains the three handles an operator
  surface needs: `embedding` (the only sanctioned write-path embed outside the cascade),
  `familyOf(cluster)` (the same map the embed leg scores with, unknown clusters `out`), and
  `corpusVersion` (the stamp a promoted anchor MUST carry, or the wiring's
  `anchorFilter.corpusVersion` load filter hides it from the cascade).

### Added — `@asguardjs/asguard-core`

- **Anchor packs** — the data-package contract and the composer that folds it into one
  corpus. `AsguardAnchorPack` (`{ id, version, license, families, quality? }` — `in` /
  `benign` / `out`, each a named cluster of utterances), `composeAnchors(packs, local?)` →
  pack-namespaced clusters (`travel:trip_planning`, `generic:greetings` — collisions
  impossible), benign folded into `in` at compose (zero scorer changes), a deterministic
  composed `corpusVersion` (`generic@1.0.0+travel@0.3.0+local:<8-char hash>`; local-only
  compositions keep `asguard-v1`), each pack's declared
  `quality: { minUtterancesPerCluster }` enforced loudly (a broken pack never half-composes;
  local anchors are exempt), and the composition checks — zero `in` clusters throws, zero
  `out` clusters warns.
- **`AnchorStore.removeByPack(packId, { keepVersion? })`** — the re-seed sweep: no `opts`
  removes every row of a pack, `keepVersion` spares exactly one version's rows; rows without
  provenance (`AnchorRow.packId` / `packVersion`, both optional) are never touched, which is
  what makes a consumer's own rows structurally unsweepable.
- **`createMemoryStores(opts?)`** — the ONE canonical in-memory implementation of the four
  storage ports, the reference every storage arm is measured against: dedupe-by-id upserts,
  synthesized `anchor-N` ids (counting only the mints), strictly-expiring block windows,
  default-mode fallback, and a quiet sink consumers compose on top of. `defaultMode` seeds
  the fallback; `anchorFilter` narrows every load by corpus/model version.
- **`ModeStore.peek(agent)`** — the raw read beside `resolve`: `{ mode, updatedAt? }` for a
  stored row, `undefined` when there is none — the distinction `resolve` folds away by
  falling back to `defaultMode`. Optional on the port (a `{ resolve, set }` store still
  satisfies it), implemented by the memory reference (no write time) and pg (which selects
  `updated_at`), and pinned as a store-contract case on both arms. This is what an operator
  surface needs to answer "is this agent's mode pinned, or just the default?"
- **`DriftStore.unblock` + `DriftStore.listBlocked`** — the drift port's operator half, so
  lifting a block no longer leaves the surface for a SQL console. `unblock(identityKey)`
  deletes the identity's row outright — streak AND window (an unknown key deletes nothing
  and throws nothing, because the operator's intent is already true there);
  `listBlocked()` is the raw read — EVERY stored row as a named `DriftRow`
  (`{ identityKey, streak, blockedUntil? }`, the window attached only where one exists),
  streak-only rows included, so an operator sees who is walking toward a block as well as
  who is under one. Liveness ("is this identity blocked RIGHT NOW") stays a read-time
  computation against the caller's clock — the row only ever says when a window ENDS.
  Implemented by the memory reference and pg, pinned as store-contract cases on both arms.
- **`AnchorStore.nearest?`** — the optional cosine suspect search behind verdict promotion:
  `nearest(vector, { limit? })` ranks every stored row by cosine similarity and returns them
  descending with their `similarity`, so an operator can ask "which of MY anchors does this
  verdict look like?" before promoting into a cluster. Optional on the port — a store
  without a search simply cannot answer, and the surfaces that need one say so loudly
  rather than replying "no suspects".
- **`sessionId` on the `VerdictSink` input** — the sink-port input carries the optional
  session id and the orchestrator forwards `input.meta.sessionId` on every write. A write
  without one (or with a null one) never carries the key — downstream `?? null` stores the
  same row either way, and pre-field callers are unaffected.

### Added — `@asguardjs/asguard-storage-pg`

- **Schema-qualified storage**: the four tables live under a dedicated schema — `"asguard"`
  by default, configurable with `createPgStores(deps, { schema })` — and never in `public`,
  so they coexist with a consumer's own tables under one schema. Provisioning creates the
  schema first (`CREATE SCHEMA IF NOT EXISTS`) and every statement (DDL, stores, retention)
  is schema-qualified; the name must be a plain identifier and anything else throws a plain
  `Error` at construction, before any connection is opened. The `*_DDL` constants are the
  default schema's statements; the new `*Ddl(schema)` builders emit them for a custom one.
- **The first storage plugin**: Postgres/pgvector implementations of all four ports on four
  tables (`asguard_anchors`, `asguard_agent_modes`, `asguard_drift`, `asguard_verdicts`),
  behind one `createPgStores({ connectionString | pool })` factory — plus `info`, the bundle's
  `PgStorageInfo` (`kind`, `host`, `port`, `database`, `schema` — derived from the connection
  string, no user or password field to leak) so a deployment can say where its data lives —
  and the exported schema of record (the `*_DDL` statements and their provisioners) so a
  consumer embedding asguard into its own migration system runs the exact DDL instead of a
  forked copy.
- **Provisioning never aborts boot.** The DDL is idempotent and runs at construction; a
  database that is down, mid-migration, or missing pgvector still yields the bundle,
  `provision()` reports `{ ok: true } | { ok: false, error }` (never throws), and the stores
  surface the real `AsguardPgError` per operation. Failure lines are silent unless a
  `logger` is passed; `MISSING_CREDENTIALS` (no connection string) stays the one boot throw.
  Pool ownership is one rule: a factory-built pool ends on `close()`, an injected pool is
  never configured and never ended.
- **Telemetry you can switch off.** `telemetry: false` withholds the verdicts ledger
  entirely — no table, no index, and a quiet no-op sink rather than a thrower — but boot
  still logs one line (when a `logger` is passed) that calibration data will not accumulate.
  The ledger has no content column, so verdicts are analyzable without storing message text.
  Retention is consumer-scheduled (`runRetention`, default 30 days, strictly `<`), carried by
  the bundle and exposed standalone.
- **The ledger's read surface** — `ledgerStats(deps, { schema? })` (total,
  allowed, deflected, `ambiguous`, per-leg split) and `recentVerdicts(deps,
  { schema?, limit? })` (the newest-first feed), schema-qualified and
  parameterized like the write path, reading the same frozen DDL — no new
  column, no migration. The buckets read the **effective** action
  (`COALESCE(original_action, action)`): in shadow — the posture dogfooding
  runs in — a would-have-deflect is stored as `allow` with the intent in
  `original_action`, so bucketing the literal column would read a shadow
  ledger as 100% allowed and leave `deflected` empty; `ambiguous` counts the
  embedding band and overlaps the other two rather than partitioning them.
  `recentVerdicts` reports the effective action with the raw
  `original_action` beside it. No raw text on the way out either — neither
  statement selects `reason` or synthesizes a content column — and the guards
  run before the pool is touched (schema, limit), pool errors surfacing as
  `PG_UNREACHABLE`.
- **The record-level read pair** — `getVerdict(deps, id)` answers one whole verdict row
  (the ten feed fields plus `id`, the stored embedding, `embed_model`, `lang` and
  `message_id`), `undefined` for a miss — an id is a lookup, not a filter; and
  `corpusModelVersions(deps)` lists the distinct encoders the corpus carries — the
  single-embedding-space check a promote gate reads before deciding to reuse a stored
  vector. Same schema knowledge and pre-pool guards as the aggregates beside them, and no
  raw text on the way out.
- **`embed_model` on the verdicts table** — provenance for stored embeddings, added by an
  additive, idempotent `ADD COLUMN IF NOT EXISTS` the boot chain runs after the CREATE, so
  every pre-existing deployment gains it at its next boot with the old rows surviving NULL.
  The sink stamps it on the with-embedding shape alone: a row only knows what minted its
  vector when the row has one, and NULL (no embedding stored, or a row that predates the
  column) is "provenance unknown" — the state a promote flow must never reuse a vector from.
- **`nearest` — the pg anchor search** — pgvector cosine ranking behind core's optional
  `AnchorStore.nearest`: every row the store holds, `anchorFilter` untouched, similarity
  descending. A zero-norm query vector scores 0 rather than dividing by zero — the port's
  "no direction, no similarity" rule, honored by the SQL instead of surfacing as a pg
  error or a NaN.
- **Guards where correctness needs them, none where it would hurt.** The anchor path rejects
  non-768-dim and non-unit vectors before any SQL (`DIMENSION_MISMATCH` / `NON_UNIT_VECTOR`,
  and `anchorFilter` narrows loads by model/corpus version); the sink's embedding is ungated —
  the `vector(768)` column is the dim check, non-normalized vectors store as-is, and
  telemetry never blocks a verdict.
- **The store contract suite** — `defineStoreContract` / `defineAnchorFilterContract`, the
  port-behavior cases every storage arm must pass: dedupe-by-id upserts, synthesized ids and
  their collision, modality filtering, mode fallback, block-window expiry, sink resolution.
  The memory arm runs it green with no database; the pg arms register the same cases. Green
  here is what makes a store drop-in interchangeable — and how a redis package would prove
  itself.
- **CI runs the pg suites for real.** Both workflows start a `pgvector/pgvector:pg16` service
  container for the main suites and a plain `postgres:17` for the missing-extension
  provisioning case (`ASGUARD_PG_NOEXT_URL`), so no pg case — including the extension-absent
  one — is skipped in CI. Locally the suites skip loudly, printing the docker one-liner.
- **`session_id` on the verdicts table** — the chat session a verdict came from, stamped by
  the sink from the sink-port input's new optional `sessionId` (core's orchestrator threads
  `input.meta.sessionId` through every `emit()` path — blank-content, kill switch, a thrown
  leg, the final verdict and the fail-open net alike — and a write without one never carries
  the key). Fresh installs get the column straight in `verdictsDdl`; existing ones gain it
  through `verdictsSessionIdDdl` — the same additive, idempotent `ADD COLUMN IF NOT EXISTS`
  contract as `embed_model`, exported and wired into `verdictsSteps` — with pre-column rows
  surviving NULL, the verdicts that predate session attribution. `recentVerdicts` and
  `getVerdict` select and map it as `LedgerRow.sessionId: string | null`.

### Added — `@asguardjs/asguard-bench`

- A benchmark harness for the "Beats Good Enough" bar: the asguard cascade measured
  head-to-head against `@openai/guardrails`'s `Off Topic Prompts` check on a versioned,
  labeled corpus (`corpus-v1`, 260 cases — in-scope social/meta/boundary; out-of-scope
  direct/injection and the laundered subset).
- Deterministic 40/60 calibration/held-out split, sha256-keyed on the corpus version (first
  salt meeting the held-out quotas), so the embed leg's thresholds are fit on the
  calibration split only and every reported FPR/FNR is out-of-sample.
- τ fitting (2nd-percentile pass/block quantiles, balanced-accuracy margin sweep), two
  measurement arms with a pinned openai invocation (input-only `runGuardrails`, threshold
  0.7), and a markdown + JSON report that states the bar verdict clause by clause —
  appending the design addendum's pivot note when the bar fails.
- **Operator-run only:** it needs `GEMINI_API_KEY` and `OPENAI_API_KEY` and calls live
  providers — CI never runs the bench. Private like the rest of the repo; the package is
  `private: true` and never published.

### Added — `@asguardjs/asguard-anchors-*`

Four starter anchor packs — npm **data packages** of labeled utterances
(`family → cluster → utterances`), text-only and encoder-neutral (the
consumer's encoder derives the vectors at seed), each carrying a declared
quality bar `composeAnchors` enforces at construction, MIT, and a README with
its cluster map, quality bar and recommended scope text (documentation only —
the judge's questions stay consumer code). Install one (or generic plus a
domain pack), pass it to `createAsguard({ packs: [...] })`, and the guard has
a working scope on day one.

- `@asguardjs/asguard-anchors-generic` — the standalone-usable pack:
  universal-in social (identity, capabilities) and the benign small-talk
  surface it folds into, plus the universal-out perimeter (content generation,
  homework, regulated advice, other products) that lets the embed leg redirect
  rather than only judge. 10 clusters, ≥ 12 utterances each (121 total). Works
  alone as a degenerate guard — the umbrella logs a warning until a domain pack
  or local anchors arrive.
- `@asguardjs/asguard-anchors-travel` — the deep domain draft: flight search,
  booking, changes and cancellation, hotels, day planning and itineraries,
  landmarks, billing and account status. 7 clusters, ≥ 8 utterances each;
  drafted from the design's known travel domain — production saved sessions are
  the refinement source (shadow dogfooding, plan-11 mining).
- `@asguardjs/asguard-anchors-hr` — a small format-proving pack: time off,
  benefits, payroll, onboarding paperwork (4 clusters, ≥ 5 utterances each).
- `@asguardjs/asguard-anchors-account-management` — a small format-proving
  pack: password and login, profile and settings, subscription and billing,
  data and privacy (4 clusters, ≥ 5 utterances each). Pack id
  `account_management` — npm names allow the hyphen, the frozen cluster-id
  validator does not.

### Added — `@asguardjs/asguard-nestjs`

- **The cascade as a Nest dependency**: `AsguardModule.forRoot(options)` — the options are
  the umbrella's `AsguardOptions` verbatim (`pg` one-liner, `stores` bundle, `packs`,
  `telemetry`, `schema` all pass straight through) plus the module's own three (`agents`,
  `copy`, `logger`), and the arming is an awaited async factory provider: Nest instantiates
  the module only after `createAsguardWiring` resolves, so the cascade is armed — anchors
  embedded, incremental seed done, storage connected — by the time `compile()`/`init()`
  returns, and a seed rejection is a real boot error you can catch at startup, never a
  fire-and-forget unhandled rejection. `forRootAsync({ imports, inject, useFactory })` is
  the ConfigService discipline — the factory's `inject`s resolve first and its promise is
  awaited, so the options are plain data by the time the wiring factory runs. Both build the
  same provider chain (`ASGUARD_OPTIONS` → `ASGUARD_WIRING` → `TopicGuardService`) and both
  register zero routes.
- **`TopicGuardService`** — the injectable one-call-per-turn surface:
  `check({ text, identityKey, agent?, sessionId? })` returns the umbrella's `Verdict`, and
  the operator reads ride beside it — `mode(agent)`, `setMode(agent, mode)`, `status()` and
  `copy`, the resolved refusal pair. Thin on purpose (the umbrella's guard does the work),
  with two rules of its own: the registry check on `check`, and the pool teardown on
  destroy — `OnModuleDestroy` ends the pool the wiring factory built via the `pg:` path,
  while a `stores:` bundle you passed is never touched. `status()` reads the mode store's
  raw `peek` rather than `resolve`, so an absent row reports `defaultMode` here instead of
  through the silently-defaulting resolve, and `updatedAt` appears only where the store
  records write time.
- **`GuardAdminController` — opt-in, never auto-registered.** The DynamicModule carries no
  `controllers` key, ever: the consumer imports the class into their own module's
  `controllers` array, behind THEIR auth (asguard ships no auth — in triptip it is the same
  `CloudRunAuthGuard` that fronts every other `/internal/*` route). Four routes under
  `internal/guard` — `GET status`, `GET mode/:agent`, `POST mode` (flip →
  `{ agent, previous, current, appliedAt }`) and `POST check` (one turn through the REAL
  cascade from the Swagger console, the reply cut to the verdict's seven operator fields) —
  and `POST mode` takes `"all"`, fanning out over the configured registry, sequential on
  purpose so `previous`/`current` are each store's real transitions.
- **The admin API** — the four operator surfaces as one bundle and the document that
  describes it. `GUARD_ADMIN_CONTROLLERS` is `[GuardAdminController, AnchorAdminController,
  DriftAdminController, ObservabilityAdminController]`, still never registered by the
  module: mount the bundle (or a subset) behind YOUR auth and the cascade gains an operator
  loop — anchor CRUD plus the two-route verdict→anchor promotion (`POST anchors/promote`,
  dry-run first at `GET anchors/promote-preview`), the suspect search
  (`GET anchors/near?verdictId=`), the drift ledger with its one-DELETE reset, and the pg
  verdict ledger's read-only feed/record/summary. The resource controllers inject one
  normalized context (`ASGUARD_ADMIN`: guard + wiring + the boot's own stores + `pgDeps`
  key-absent when no pg built it), and every pg-only route throws `AdminRequiresPgError`
  on a boot without it — loud, never an empty reply that reads as "no such verdict". No
  auth ships, no exception filters either: the admin error paths throw bare `Error`, which
  Nest maps to a plain 500 with the reason in the message.
- **`buildAsguardOpenAPIDocument()`** — the admin surface as an OpenAPI 3 document, reflected
  straight off those controller classes with no Nest application required: paths and verbs
  from the routes' decorator metadata, one tag per controller (`modes` / `anchors` / `drift`
  / `observability`), every query and path parameter, request body, declared reply and DTO
  schema, and a bearer scheme that is a PLACEHOLDER for the consumer's real auth.
  `info.version` is threaded from the package's own version (`ASGUARD_NESTJS_VERSION`,
  pinned to `package.json` by a test, so a bump cannot desync the document). Two lines in a
  bootstrap serve it: `SwaggerModule.createDocument(app, buildAsguardOpenAPIDocument())`,
  then `SwaggerModule.setup(...)`.
- **The registry validates, on both paths.** `agents: string[]` in the options: `check`'s
  agent must be one of them when set (a rejection naming the configured agents — a missing
  or unknown agent is a caller bug, loud), `status()` lists exactly them, and the
  controller's flips enforce the same rule — a typo'd agent name is a loud rejection rather
  than a silently-created mode row, and `"all"` with no registry is rejected rather than
  reading as a successful flip of nothing.
- **Refusal copy ships as constants, never executed** — `DEFAULT_REDIRECT_COPY` /
  `DEFAULT_BLOCK_COPY`, domain-neutral because the words that turn a user away are the
  consumer's voice; `copy: { redirect, block }` replaces either half. Synthesizing the
  reply, streaming it, marking the conversation stay consumer-side, exactly like verdict
  execution itself: the package ships words, not endpoints.
- **`sessionId` on the observability DTOs** — `LedgerRowDto` gains the nullable field
  (`@ApiProperty`, `string | null`), mapped key-by-key onto both read routes — the feed
  (`GET internal/guard/observability/verdicts`) and the record (`GET …/verdicts/:id`) — the
  id an operator deep-links back to the conversation from; NULL when the write carried no
  session or the row predates the column.

### Changed — `@asguardjs/asguard`

- **`anchors: {}` fails loudly at seed** — an empty local composition (no
  clusters from packs or your own anchors) used to seed nothing and arm a guard
  whose embed leg abstained forever; the composer's validation now surfaces as
  a seeding error instead of silently seeding nothing.

### Fixed — `@asguardjs/asguard`

- **Playground `--pg` verdicts landed nowhere.** The REPL's rebuild replaced
  `wiring.sink.write` with a log-only function, cutting the delegation to the
  pg verdict sink (the overwrite predated the log+delegate wrapper and was
  never updated), so every `--pg` session left an empty ledger — anchors
  persisted, verdicts did not. The replacement now chains: print the
  `[TOPIC GUARD]` line exactly as before, then embed the message through the
  session's embedding port and hand the extended row (embedding + `lang`) to
  the wired pg sink — log → embed → pg write, no double log. The chain stays
  inside the write the orchestrator calls fire-and-forget: a rejecting embed
  or write is caught and logged, `check()` still resolves, the REPL continues
  (pinned by tests from the playground side).
- **Playground module no longer boots the CLI on import** — the entrypoint
  is guarded (`isDirectRun`, symlink-aware for `node_modules/.bin` bins),
  fixing the unhandled `process.exit(1)` that failed the monorepo
  `npm test` whenever the playground was imported in tests.
- **A `--pg` playground restart booted believing the creation default** —
  a session that flipped to `enforce` and restarted armed believing
  `shadow`: the banner said one thing while the persisted mode store (runtime
  truth) said another. Boot now syncs from the store's raw `peek` — a
  persisted `shadow`/`enforce` wins, an absent row (or no pg) keeps the
  incoming creation mode.

### Fixed — repository

- **Workspace builds run in dependency order** — `npm run build` now chains the
  per-package builds (core → adapters → bench → umbrella) instead of npm's
  alphabetical `--workspaces` iteration, which built `asguard`/`bench` before
  their dependencies' `dist/` existed and failed clean CI builds (Node 22 and
  24) with `TS2307: Cannot find module '@asguardjs/asguard-core'`.

## [0.1.0] — 2026-11-27

First release of the guardrail cascade: the core library and the four MVP
provider adapters. Everything in this release ships behind injectable ports —
the core has **zero runtime dependencies**.

### Added — `@triptip-org/asguard-core`

- The tiered cascade behind one `check()` call per user turn:
  **embedding fast path** (`EmbedTextLeg` — per-cluster centroids, cosine
  scoring, margin anti-tie rule, short-message rule, verdict LRU cache) →
  **decision leg** (`DecisionsLeg` — calibrated yes/no bands over the message
  plus the last N context turns, greeting carve-out) → **drift blocking**
  (identity-keyed consecutive-deflect streak, configurable block window).
- Orchestrator with three modes: `shadow` (default — every verdict logged,
  nothing blocks, deflects converted to allow + `flagged` with
  `signals.originalAction` preserved), `enforce`, `disabled`. Mode resolution
  is TTL-cached with fail-open fallback to the configured default.
- The injectable port surface: `EmbeddingPort`, `DecisionPort`,
  `AnchorStore`, `ModeStore`, `DriftStore`, `VerdictSink`, `LoggerPort`.
- Fail-open totality: port errors, timeouts, leg throws, sink rejections,
  mode-store failures and malformed input all resolve to a verdict (never
  throw out of `check()`), each pinned by tests — including a test that fails
  if the outer safety net is deleted.
- Scripted verdict constants (`REDIRECT_REASON`, `BLOCK_REASON`) — refusal
  reasons are fixed, never generated.
- `DEFAULT_CONFIG` with the provisional calibration (τ 0.82/0.82, margin 0.15,
  judge bands 0.8/0.3, drift 3/24h, timeouts 300/1500ms), deep-frozen;
  `thresholdsByAgent` + `resolveThresholds` for per-agent overrides.
- End-to-end test over the design's canonical cases (fast-path allow, embed
  redirect, context escalation, drift block on the third deflect, non-ASCII
  content, shadow conversion).

### Added — `@triptip-org/asguard-embeddings-google`

- `createGeminiEmbedding`: `gemini-embedding-001` at 768 dims with
  `CLASSIFICATION` task type (pinned defaults), L2-normalized output,
  `${model}@${dims}/${taskType}` space identity (`modelVersion`), batch
  `embedMany`, injected-client-or-apiKey construction.

### Added — `@triptip-org/asguard-embeddings-openai`

- `createOpenAIEmbedding`: `text-embedding-3-small` at 1536 dims (configurable
  via the `dimensions` parameter), normalizes the upstream's non-unit vectors,
  dims-keyed `modelVersion`, native array batching.

### Added — `@triptip-org/asguard-decisions-google`

- `createGeminiDecisions`: native `gemini-decision-1` judge. Maps
  `p = noul` — the API's **calibrated P(true)** — and deliberately ignores
  `confidence` (`max(noul, 1 − noul)`, direction-blind), with a test that
  rejects a `confidence`-only reply so the mapping cannot be "simplified".
  Verbatim question forwarding; context turns oldest-first as flat
  `TextContent` blocks (shape verified against the installed SDK types).

### Added — `@triptip-org/asguard-decisions-openai`

- `createOpenAIDecisions`: strict `json_schema` structured-output judge on
  `gpt-4.1-mini`, same validation ladder and uncalibrated thresholds
  (`llmAllow` 0.85 / `llmBlock` 0.2 — self-reported confidence skews high),
  null-content rung for refusal replies.

### Added — all adapters (shared posture)

- Injected-client-or-apiKey construction: tests and consumers can inject a
  minimal structural client slice; the SDK loads lazily (ESM-typed SDKs under
  a CJS package) and never when a client is injected.
- `MISSING_CREDENTIALS` at construction (trim-checked) — a missing or
  empty key is a configuration error and fails loud at boot, never as a
  runtime failure the cascade would fail open on.
- Typed `AsguardAdapterError` ladders; adapters throw, the core fails open.
  No retry, no caching, no raw-text logging in any adapter.
- Per-judge `SUGGESTED_THRESHOLDS` exports (calibration-pending).
- README per package, including the load-bearing invariants (`p = noul`,
  normalization, `modelVersion` identity).

### Added — repository

- CI: `ci-pr` verifies every pull request; `ci-main` verifies every push to
  `main` — build, strict typecheck (including tests), and the full test suite
  on Node 22 and 24.
- Root README with logo, status chips, installation and a full quick start;
  per-package READMEs.
- `typecheck` npm script; per-package `tsconfig.test.json` so test code is
  type-checked.

### Security & posture

- `engines: >=22` (required by `@google/genai` 3.x; Node 20 is EOL).
- No content leaves the caller except to the configured providers: verdicts
  carry actions, scores and band fields — never message text.
- The only error adapters throw at boot is configuration-shaped
  (`MISSING_CREDENTIALS`); runtime errors always resolve through the core's
  fail-open policy.

### Limits (what this release does not include yet)

- **No storage implementation.** `AnchorStore`, `ModeStore`, `DriftStore` and
  `VerdictSink` must be implemented by the consumer (in-memory implementations
  work; the pgvector reference store is a planned package).
- **No starter anchor corpora.** Consumers seed their own labeled exemplars;
  ready-made anchor packs are a planned feature.
- **No framework integration.** The NestJS module (`forRoot`/DI) is planned;
  today the guard is wired by hand.
- **Provisional thresholds.** All calibration values are starting points; the
  benchmark harness and telemetry-based calibration come later.
- **Text modality only** for the shipped legs; the port surface already
  carries `modality` for future multimodal legs.
- **Unpublished.** Packages are not on a registry yet; consume the repository
  directly until private-phase publishing (GitHub Packages) lands.

[0.1.0]: https://github.com/triptip-org/asguard/pull/1

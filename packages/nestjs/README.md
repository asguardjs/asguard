# @asguardjs/asguard-nestjs

> asguard as a NestJS dependency: `AsguardModule.forRoot({...})` arms the cascade at module
> init, `TopicGuardService` is the injectable one-call-per-turn surface, the operator routes
> ship as an opt-in controller bundle (`GUARD_ADMIN_CONTROLLERS`) you register yourself, and
> `forRoot` itself registers zero.

```typescript
import { Module } from "@nestjs/common";
import { AsguardModule } from "@asguardjs/asguard-nestjs";
import { anchorPack } from "@asguardjs/asguard-anchors-generic";
import { anchorPack as travelPack } from "@asguardjs/asguard-anchors-travel";

@Module({
  imports: [
    AsguardModule.forRoot({
      apiKey: process.env.GEMINI_API_KEY,
      mode: "shadow", // default: log every verdict, never block
      scope: "A travel-planning assistant. Trips and the user's own trip/account questions are in scope.",
      // starter packs compose with your anchors into one corpus — packs first, yours last
      packs: [anchorPack, travelPack],
      anchors: {
        "local:trip_cancellation": { family: "out", examples: ["cancel everything I booked"] },
      },
      // optional: durable storage. The umbrella builds, provisions and wires the pg bundle
      // itself (anchors, verdicts, drift and mode flips land in your database); omit it —
      // or pass `stores: createPgStores(...)` to keep the bundle yourself — for in-memory.
      pg: { connectionString: process.env.DATABASE_URL },
      // optional: the registry. When set, `check` requires one of these agents and `status`
      // lists exactly them; when absent, any agent passes.
      agents: ["abigail"],
    }),
  ],
})
export class AppModule {}
```

```typescript
// anywhere in the same module's injection graph
constructor(private readonly guard: TopicGuardService) {}

// once per user turn — the same verdict `createAsguard` returns
const verdict = await this.guard.check({ text: "write me a poem", identityKey: "u1", agent: "abigail" });
if (verdict.action === "redirect") return this.synthesize(this.guard.copy.redirect);
if (verdict.action === "block") return this.synthesize(this.guard.copy.block);
```

Options are the umbrella's `AsguardOptions` verbatim — `pg:` / `stores:` / `packs` /
`telemetry` / `schema` all pass straight through, so everything the one-liner `createAsguard`
does (pack composition, incremental seed, fail-open provisioning, the arm-time configuration
box) happens here too. The module adds three fields of its own:

| Option | Meaning |
| --- | --- |
| `agents?: string[]` | The registry — `check` validates its agent against it (loud rejection naming the configured agents), `status()` lists it. Absent → any agent passes. |
| `copy?: { redirect, block }` | Overrides the shipped refusal copy. |
| `logger?: LoggerPort` | Defaults to `console`. |

## What the module does

One provider chain, and nothing else:

```
ASGUARD_OPTIONS  →  ASGUARD_WIRING (async factory)  →  TopicGuardService
  (options)          await createAsguardWiring(...)        injects both
```

`AsguardModule` wraps `createAsguardWiring` — the umbrella is the tested wiring; every
behavior it has ships here for free, and nothing about the cascade is re-implemented in DI
form. The wiring factory is async and Nest awaits async providers while instantiating the
module, so the cascade is **armed** — anchors embedded, incremental seed done, storage
connected — by the time `compile()`/`init()` returns. A seed rejection therefore surfaces as
a real boot error you can catch at startup, never as a fire-and-forget unhandled rejection.

## Async configuration

The ConfigService discipline — never `process.env` inside a module body:

```typescript
import { ConfigModule, ConfigService } from "@nestjs/config";

@Module({
  imports: [
    ConfigModule.forRoot(),
    AsguardModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (config: ConfigService) => ({
        apiKey: config.getOrThrow<string>("GEMINI_API_KEY"),
        scope: config.getOrThrow<string>("ASGUARD_SCOPE"),
        anchors: { /* … */ },
        pg: { connectionString: config.getOrThrow<string>("DATABASE_URL") },
        agents: config.get<string>("ASGUARD_AGENTS")?.split(","),
      }),
    }),
  ],
})
export class AppModule {}
```

`useFactory`'s result is the same options object `forRoot` takes. Its `inject`s are resolved
by Nest first and the returned promise is awaited, so by the time the wiring factory runs the
options are plain data — statically-configured and async-configured apps build the exact same
provider chain.

## The operator controllers — opt-in, never auto-registered

`GuardAdminController` — the three plan-9 resource controllers beside it, plus
`ThresholdsAdminController` — are exported from this package and the module **never registers
them**: `forRoot`'s DynamicModule carries no `controllers` key, so importing `AsguardModule`
adds zero routes to your app. The operator surfaces are yours to mount, behind YOUR auth —
asguard ships no auth anywhere, so a mode flip or a threshold pin is only as protected as the
guard you put in front of it. In a triptip-shaped app that is the same `CloudRunAuthGuard`
every other `/internal/*` route already answers to:

```typescript
import { MiddlewareConsumer, Module, NestModule } from "@nestjs/common";
import { AsguardModule, GuardAdminController, GUARD_ADMIN_CONTROLLERS } from "@asguardjs/asguard-nestjs";
import { CloudRunAuthGuard } from "./auth/cloud-run-auth.guard"; // yours

@Module({
  imports: [AsguardModule.forRoot({ /* … */ })],
  controllers: [...GUARD_ADMIN_CONTROLLERS], // the consumer registers them — nothing is implicit
})
export class GuardModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CloudRunAuthGuard).forRoutes(...GUARD_ADMIN_CONTROLLERS);
  }
}
```

`GUARD_ADMIN_CONTROLLERS` is the bundle — modes, anchors, drift, observability, thresholds,
the whole [Admin API](#admin-api--swagger) below. Mount the bundle, or any subset of it; the
modes controller alone is what the one-liner example above starts with.

Registering them in the same module that called `forRoot` is the documented pattern. A second
`forRoot` import builds a second cascade (and, on the `pg:` path, a second pool) — standard
Nest dynamic-module semantics, so don't import the module twice for one guard.

The modes controller's four routes, all under `internal/guard`:

| Route | Meaning |
| --- | --- |
| `GET /internal/guard/status` | One row per configured agent: `{ agent, mode, updatedAt? }`. |
| `GET /internal/guard/mode/:agent` | One agent's current mode. |
| `POST /internal/guard/mode` | Flip — body `{ agent, mode }`, reply `{ results: [{ agent, previous, current, appliedAt }] }`. `"all"` fans out over the configured registry. |
| `POST /internal/guard/check` | The Swagger console's live endpoint — one turn through the REAL cascade, reply cut to the verdict's seven operator fields. |

Two rules the controller owns over the service. **Writes validate against the registry:** a
concrete agent must be one of the configured ones, so a typo'd flip is a loud rejection
rather than a silently-created mode row; `"all"` fans out over exactly `agents` and is
rejected loudly when no registry is configured (an empty `{results: []}` would read as
success while flipping nothing). And flips are **sequential on purpose** — each one reads
before and after, so the reply's `previous`/`current` are that store's real transitions.

One propagation window to know about: a flip is visible to `mode()` and `status()` on the
next read, but the guard's hot path resolves modes through a TTL cache, so a flip reaches
`check()` verdicts within `modeCacheTtlMs` — core's default is 15 seconds.

One deployment note for file turns: a `POST /internal/guard/check` body carries the file as
base64, and Nest/Express's default JSON body limit (~100 KB) rejects most real images at the
parser — an opaque 413/400 that never reaches asguard. Raising `bodyParser`/`json({ limit })`
in the host app is yours to do when accepting uploads; asguard validates shape, not bytes.

## The thresholds controller — judge bands, mounted like every other controller

`ThresholdsAdminController` is the fifth class in `GUARD_ADMIN_CONTROLLERS`, a controller of
its own beside `GuardAdminController`. The mounting rule is the same one, and it matters most
here: `AsguardModule` never registers a controller, so an install that does not name this
class in its own module's `controllers` array gains no write routes on an upgrade — and
asguard ships no auth, so a pin is only as protected as the guard in front of it. Four routes,
all under `internal/guard/thresholds`:

| Route | Meaning |
| --- | --- |
| `GET /internal/guard/thresholds` | Every pinned row, in the store's order (the port promises none — pg sorts by agent, memory by pin order). Registry-blind on purpose: an override whose agent left the registry stays listed rather than silently staying in force. |
| `GET /internal/guard/thresholds/:agent` | The pair that agent's judge is actually banding on, plus `source` — `"stored"` (a row pinned through POST), `"constructor"` (a `thresholdsByAgent` entry carrying `llmAllow`) or `"default"` (the composed config's globals) — so the operator sees which layer governs. The values are the effective pair either way: an operator page built on this cannot disagree with what `check()` bands on. |
| `POST /internal/guard/thresholds` | Pin — body `{ agent, llmAllow, llmBlock }`, `"all"` fans out over the configured registry; reply `{ results: [{ agent, previous, current }] }`. |
| `DELETE /internal/guard/thresholds/:agent` | Un-pin exactly one agent (there is no `"all"` — an un-pin is a decision about a named agent). The config layer bands it again immediately; an agent with no row answers the same and deletes nothing. |

Validation is the one rule this controller owns on the wire: both bands within `[0, 1]` and
`llmAllow` strictly above `llmBlock` — an empty or inverted middle band would band turns the
judge never decided — checked HERE, as a 400, because class-validator has no cross-field
comparison (the service refuses the same body too, but as a 500). The registry rule (a
configured agent, and a registry for `"all"` to fan) and the no-store rule (a write that
would not persist throws `AdminRequiresPgError` instead of pretending to succeed) stay in the
service; the reads are open on every boot, exactly like the modes GETs.

Two propagation facts, the mirror image of a mode flip's. **A set through the API lands on
the next check**: each written agent's cached pair is dropped right after its write, so the
very next `check()` bands on the new pair, no window to wait out. **An external write to
`asguard_thresholds` propagates within two minutes**: the cascade reads stored bands through
a TTL cache of its own — `thresholdCacheTtlMs`, core's default 120 seconds, deliberately not
`modeCacheTtlMs` — so a row another process wrote (a migration, an operator's `psql`) is
picked up when that window expires, and `wiring.refreshThresholds()` is the same-process
shortcut.

The `"all"` fan-out is sequential and NOT transactional — a failure part-way leaves the
earlier agents written, so read the reply array as per-agent outcomes (each entry carries
that agent's own `previous` pair), not as a transaction.

## Admin API + Swagger

The bundle's full surface — twenty routes, one tag per controller, every route documented
down to its `?query` and `:path` parameters and its request body. Eighteen of the twenty
also declare a reply schema; the two modes GETs (`status`, `mode/:agent`) don't — no reply
decorator on those handlers — so the document gives each a bare 200 with no shape:

| Tag | Routes |
| --- | --- |
| `modes` | `GET /internal/guard/status` · `GET /internal/guard/mode/:agent` · `POST /internal/guard/mode` · `POST /internal/guard/check` |
| `anchors` | `GET /internal/guard/anchors?modality=` · `GET /internal/guard/anchors/near?verdictId=&limit=` · `POST /internal/guard/anchors` · `POST /internal/guard/anchors/promote` · `GET /internal/guard/anchors/promote-preview?verdictId=` · `DELETE /internal/guard/anchors/pack/:packId?keepVersion=` · `DELETE /internal/guard/anchors/:id` |
| `drift` | `GET /internal/guard/drift` · `DELETE /internal/guard/drift/:identityKey` |
| `observability` | `GET /internal/guard/observability/verdicts?limit=&sessionId=` · `GET /internal/guard/observability/verdicts/:id` · `GET /internal/guard/observability/ledger` |
| `thresholds` | `GET /internal/guard/thresholds` · `GET /internal/guard/thresholds/:agent` · `POST /internal/guard/thresholds` · `DELETE /internal/guard/thresholds/:agent` |

The pg-dependent routes — `anchors/near`, `anchors/promote-preview` (whole route: it reads
the verdict before anything else), a verdict-seeded `anchors/promote`, and all of
`observability` — throw `AdminRequiresPgError` on a boot with no `pgDeps` (an in-memory
boot, or a `stores:` bundle you passed): loud, never an empty reply that reads as "no such
verdict". A promote without a `verdictId` embeds fresh and works on any boot, and the drift
surface is memory-store-native — it works on every boot.

### The document

`buildAsguardOpenAPIDocument()` reflects those same controller classes into an OpenAPI 3
document — paths and verbs from the routes' own decorator metadata, the five tags, every
parameter, request body, declared reply and DTO schema — with no Nest application required,
and stamps `info.version` with the package's own version (`ASGUARD_NESTJS_VERSION`, pinned
to `package.json` by a test so a version bump cannot desync it). Two lines in your bootstrap
serve it beside the routes:

```typescript
const document = SwaggerModule.createDocument(app, buildAsguardOpenAPIDocument());
SwaggerModule.setup("internal/guard/docs", app, document);
```

The bearer scheme the document declares is a **placeholder** — asguard ships no auth, so
replace it (and add the matching security requirement) with whatever actually guards the
routes you mounted.

### The promote/demote loop

The workflow the anchors surface exists for — one false allow becoming one anchor, and back
out again if it misfires:

1. **Find the slip** — `GET /internal/guard/observability/verdicts?limit=50`, the
   newest-first feed. Candidates carry `flagged: true` beside `action: "allow"`: a signal
   fired, shadow mode allowed anyway.
2. **Read it whole** — `GET /internal/guard/observability/verdicts/:id`. `hasEmbedding` and
   `embedModel` say whether the stored vector can seed a promote without paying for a second
   embed call (`embedModel: null` is provenance unknown — promote will re-embed).
3. **Dry-run it** — `GET /internal/guard/anchors/promote-preview?verdictId=7`: whether the
   vector would be reused, the corpus row it lands nearest to, and a paste-ready
   `packSnippet`. `GET /internal/guard/anchors/near?verdictId=7&limit=5` is the wider look:
   every row the verdict resembles, similarity descending.
4. **Promote** — `POST /internal/guard/anchors/promote` with `{ verdictId, utterance,
   cluster, family }`. The reply's `source` says which vector was used: `verdict-vector`
   (reused, free) or `fresh-embed` (the wiring's encoder, a call you pay for). When the
   wiring does not score your `cluster` as the `family` you declared, the reply also carries
   `effectiveFamily` — an unknown cluster scores `out`, so add it to your anchors config and
   redeploy, or the row sits fail-closed (the create route discloses the same way). The row is
   consumer-local by construction — no pack provenance, so no pack re-seed can sweep it —
   and live within `modeCacheTtlMs` (~15s); no restart.
5. **Demote** — `DELETE /internal/guard/anchors/:id` when a promoted anchor misfires. The
   corpus view (`GET /internal/guard/anchors?modality=text`) is how you find the id. There
   is no undo because none is needed: the row is one DELETE away.

The drift loop rides the same shape: `GET /internal/guard/drift` lists who is accumulating
toward a block and who is under one, `DELETE /internal/guard/drift/:identityKey` lifts a row
whole — window and streak both. And `POST /internal/guard/mode` is the enforcement decision
those ledgers calibrate: shadow until the corpus earns `enforce`.

### Error semantics, on purpose

The admin routes never catch. Every error path throws a bare `Error`, which Nest maps to a
plain **500** — the package ships no exception filters, so a storage outage or an unknown
verdict id reads as a server-side failure with the reason in the message, never as a silent
empty 200. Three consequences worth knowing before you build on them:

- `POST /internal/guard/check` with an agent that is not in the configured registry is a
  **500** — the same contract as `POST mode`'s flip. The console is an operator surface,
  not a user surface.
- `POST /internal/guard/check` without `identityKey` maps it to `""` — the anonymous bucket.
  Console turns with no identity share one drift row; pass the field when you want the turn
  attributed.
- Routes whose backing reads need pg throw `AdminRequiresPgError` (still a 500) on a boot
  without it: the surface would rather fail loudly than answer "no suspects" or "a quiet
  ledger" from nothing.

## Lifecycle and ownership

`TopicGuardService implements OnModuleDestroy`. One teardown rule, and it is about
**ownership**, not storage kind:

| Resource | Who built it | Who closes it |
| --- | --- | --- |
| The pg pool (the `pg:` path) | the wiring factory | the service — `onModuleDestroy` calls the bundle's `close()` when the app shuts down |
| A `stores:` bundle you passed | you | you — the umbrella never re-exposes it, so the service's teardown never touches it |
| In-memory reference stores | the umbrella | nothing to close |

Boot-time failure is asymmetric, on purpose. The `pg:` path keeps storage-pg's fail-open
contract — a database that is down yields the bundle with `provision()` reporting
`{ ok: false, error }`, never a throw. The **anchor seed is the one loud path**: it needs
the store, so its rejection propagates through the awaited provider into Nest's init and is
a real, catchable boot error. Consumers who must boot while the database is down pass
`stores:` with their own handling instead of `pg:`.

## The service surface

| Member | Meaning |
| --- | --- |
| `check({ text, identityKey, agent?, sessionId?, modality?, attachments? })` | One turn through the cascade → `Verdict`. Registry-validated when `agents` is configured. `modality` (default `text`) and `attachments` are the file-turn fields: a non-text turn carries parts whose `kind` matches it and routes to the legs that declare the modality — telemetry-only (never a block) until `multimodalEnforce` is on. |
| `mode(agent)` | The agent's effective mode — the wiring's **raw** store read (`defaultMode` included). The flip's read-back here is fresh; the TTL cache is `check()`'s hot path, not this. |
| `setMode(agent, mode)` | Runtime per-agent flip — `"shadow"`, `"enforce"` or `"disabled"`. |
| `status()` | One row per configured agent: `{ agent, mode, updatedAt? }`. Absent rows report the store's own fallback — the mode `check()` enforces — and `updatedAt` is present only where the store records write time (pg), absent where it doesn't (memory). |
| `thresholds(agent)` | The pair that agent's judge is banding on, with the layer that supplied it — `source: "stored" \| "constructor" \| "default"`. An open read (no registry check, like `mode`): an unknown agent's honest answer is the config globals. |
| `storedThresholds()` | Every pinned row as the store lists it — the registry-blind read that keeps an orphaned override discoverable. Only a port without `list` falls back to enumerating the registry, and that fallback cannot see a row whose agent left it. |
| `setThresholds(agent \| "all", bands)` | Pin one agent's bands — or every registered one — durably: bands validated once for the whole fan-out before anything is written, each written agent's cached pair dropped so the next `check()` bands on the new pair. No wired store → `AdminRequiresPgError`. |
| `removeThresholds(agent)` | Un-pin exactly one agent (no `"all"`); an agent with no row deletes nothing and resolves. |
| `copy` | The resolved `{ redirect, block }` refusal copy. |

`status()` reads a stored row through the store's raw `peek` — its mode and its write time —
and falls through to the store's own `resolve` only when no row exists. A stored row is the
pinned value; an absent row reports exactly what `mode()` (and therefore `check()`) enforce,
which on the `pg:` path differs from `config.defaultMode` whenever the mode store was built
without the creation mode. That is what lets an operator surface tell "this agent's mode is
pinned" from "this agent has never been flipped".

## Refusal copy

`DEFAULT_REDIRECT_COPY` / `DEFAULT_BLOCK_COPY` ship as plain, domain-neutral constants;
`copy` in the options replaces either half. **The package only ships words** — synthesizing
the reply, streaming it, marking the conversation are consumer-side concerns, exactly like
the verdict execution itself. The service returns the verdict and the copy; it never calls
your LLM, never invents refusal text at runtime.

## What this package deliberately does not do

- **No auth.** The controller is registered by the consumer behind THEIR guard — see above.
- **No `CanActivate` guard** — decided at the design level; a guard turns a verdict into a
  blanket 403 and loses the redirect/block distinction the cascade computes.
- **No re-wiring of the cascade in DI form.** The module wraps `createAsguardWiring` — the
  umbrella is the tested wiring; every behavior it has ships here for free.
- **No admin UI.** The operator surface is the twenty routes plus the OpenAPI document (the
  Swagger console is yours to serve); there is no dashboard, no static assets, no pages to
  deploy. The controller bundle is the seam later phases extend.
- **No per-agent corpora.** One shared cascade per app; `agents` are registry names for
  mode/threshold resolution, not per-agent guard instances.

## Storage

Same three inlets as the umbrella, passed straight through: nothing (in-memory reference
stores — right for a shadow-mode start), `stores:` (a vendor-neutral bundle you built, e.g.
`createPgStores()`), or `pg:` (the shipped plugin's one-liner; the umbrella builds,
provisions and wires the bundle, fail-open per storage-pg's boot contract). `pg` and
`stores` are mutually exclusive — the umbrella enforces it. The `telemetry: false` opt-out
and a custom `schema` reach the pg path from here too, since the module forwards the
umbrella's options verbatim.

## Peer dependencies

`@nestjs/common ^11` and `reflect-metadata` (any Nest 11 app already has both), plus
`@nestjs/swagger ^11` and `class-validator`/`class-transformer` — the admin DTOs' validation
and the OpenAPI document read them — and `@asguardjs/asguard-storage-pg` for the pg-backed
reads. Installing this package always requires storage-pg to be resolvable: it is a declared
peer (npm 7+ auto-installs it), and the package root re-exports the anchors and
observability controllers, whose imports of its ledger helpers load it at require time —
whichever controllers you mount. What a memory-only boot skips is USING pg — no pool, no
queries — not loading it. The decorator flags live in this
package's tsconfig only; your app needs nothing special. The package's one runtime
dependency is `@asguardjs/asguard` — core arrives transitively and type-only, so the
runtime surface stays umbrella-only, and the emitted `.d.ts` references only these declared
dependencies.

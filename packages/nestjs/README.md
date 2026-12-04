# @triptip-org/asguard-nestjs

> asguard as a NestJS dependency: `AsguardModule.forRoot({...})` arms the cascade at module
> init, `TopicGuardService` is the injectable one-call-per-turn surface, the operator routes
> ship as an opt-in controller you register yourself, and `forRoot` itself registers zero.

```typescript
import { Module } from "@nestjs/common";
import { AsguardModule } from "@triptip-org/asguard-nestjs";
import { anchorPack } from "@triptip-org/asguard-anchors-generic";
import { anchorPack as travelPack } from "@triptip-org/asguard-anchors-travel";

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

## The operator controller — opt-in, never auto-registered

`GuardAdminController` is exported from this package and the module **never registers it**:
`forRoot`'s DynamicModule carries no `controllers` key, so importing `AsguardModule` adds
zero routes to your app. The operator surfaces are yours to mount, behind YOUR auth —
asguard ships no auth anywhere, so a mode flip is only as protected as the guard you put in
front of it. In a triptip-shaped app that is the same `CloudRunAuthGuard` every other
`/internal/*` route already answers to:

```typescript
import { MiddlewareConsumer, Module, NestModule } from "@nestjs/common";
import { AsguardModule, GuardAdminController } from "@triptip-org/asguard-nestjs";
import { CloudRunAuthGuard } from "./auth/cloud-run-auth.guard"; // yours

@Module({
  imports: [AsguardModule.forRoot({ /* … */ })],
  controllers: [GuardAdminController], // the consumer registers it — nothing is implicit
})
export class GuardModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CloudRunAuthGuard).forRoutes(GuardAdminController);
  }
}
```

Registering it in the same module that called `forRoot` is the documented pattern. A second
`forRoot` import builds a second cascade (and, on the `pg:` path, a second pool) — standard
Nest dynamic-module semantics, so don't import the module twice for one guard.

Three routes, all under `internal/guard`:

| Route | Meaning |
| --- | --- |
| `GET /internal/guard/status` | One row per configured agent: `{ agent, mode, updatedAt? }`. |
| `GET /internal/guard/mode/:agent` | One agent's current mode. |
| `POST /internal/guard/mode` | Flip — body `{ agent, mode }`, reply `{ results: [{ agent, previous, current, appliedAt }] }`. `"all"` fans out over the configured registry. |

Two rules the controller owns over the service. **Writes validate against the registry:** a
concrete agent must be one of the configured ones, so a typo'd flip is a loud rejection
rather than a silently-created mode row; `"all"` fans out over exactly `agents` and is
rejected loudly when no registry is configured (an empty `{results: []}` would read as
success while flipping nothing). And flips are **sequential on purpose** — each one reads
before and after, so the reply's `previous`/`current` are that store's real transitions.

One propagation window to know about: a flip is visible to `mode()` and `status()` on the
next read, but the guard's hot path resolves modes through a TTL cache, so a flip reaches
`check()` verdicts within `modeCacheTtlMs` — core's default is 15 seconds.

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
| `check({ text, identityKey, agent?, sessionId? })` | One turn through the cascade → `Verdict`. Registry-validated when `agents` is configured. |
| `mode(agent)` | The agent's effective mode — the wiring's **raw** store read (`defaultMode` included). The flip's read-back here is fresh; the TTL cache is `check()`'s hot path, not this. |
| `setMode(agent, mode)` | Runtime per-agent flip — `"shadow"`, `"enforce"` or `"disabled"`. |
| `status()` | One row per configured agent: `{ agent, mode, updatedAt? }`. Absent rows report the store's own fallback — the mode `check()` enforces — and `updatedAt` is present only where the store records write time (pg), absent where it doesn't (memory). |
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
- **No admin UI, no stats/verdicts/anchors endpoints.** The three routes above are the
  whole operator surface; the controller is the seam later phases extend.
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

`@nestjs/common ^11` and `reflect-metadata` (any Nest 11 app already has both). The
decorator flags live in this package's tsconfig only; your app needs nothing special. The
package's one runtime dependency is `@triptip-org/asguard` — core arrives transitively and
type-only, so the runtime surface stays umbrella-only.

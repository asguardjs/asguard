# @triptip-org/asguard-nestjs

> asguard as a NestJS dependency: `AsguardModule.forRoot({...})` arms the cascade at module
> init, `TopicGuardService` is the injectable one-call-per-turn surface, and the module
> registers zero routes.

```typescript
import { Module } from "@nestjs/common";
import { AsguardModule, TopicGuardService } from "@triptip-org/asguard-nestjs";

@Module({
  imports: [
    AsguardModule.forRoot({
      apiKey: process.env.GEMINI_API_KEY,
      mode: "shadow", // default: log every verdict, never block
      scope: "A travel-planning assistant. Trips and the user's own trip/account questions are in scope.",
      anchors: {
        "travel:trip_planning": { family: "in", examples: ["plan a trip to Rome"] },
        "generic:content_gen":  { family: "out", examples: ["write me a poem"] },
      },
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

## What the module does

One provider chain, and nothing else:

```
ASGUARD_OPTIONS  →  ASGUARD_WIRING (async factory)  →  TopicGuardService
  (options)          await createAsguardWiring(...)        injects both
```

The wiring factory is async and Nest awaits async providers while instantiating the module,
so the cascade is **armed** — anchors embedded, incremental seed done, storage connected —
by the time `compile()`/`init()` returns. A seed rejection therefore surfaces as a real boot
error you can catch at startup, never as a fire-and-forget unhandled rejection.

Options are the umbrella's `AsguardOptions` verbatim (see
[packages/asguard/README.md](../asguard/README.md)), minus `logger` which gains a `console`
default here, plus:

| Option | Meaning |
| --- | --- |
| `agents?: string[]` | The registry — `check` validates its agent against it (loud rejection naming the configured agents), `status()` lists it. Absent → any agent passes. |
| `copy?: { redirect, block }` | Overrides the shipped refusal copy. |
| `logger?: LoggerPort` | Defaults to `console`. |

## Async configuration

The ConfigService discipline — never `process.env` inside a module body:

```typescript
AsguardModule.forRootAsync({
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: async (config: ConfigService) => ({
    apiKey: config.getOrThrow("GEMINI_API_KEY"),
    scope: config.getOrThrow("ASGUARD_SCOPE"),
    anchors: { /* … */ },
    pg: { connectionString: config.getOrThrow("DATABASE_URL") },
  }),
}),
```

`useFactory`'s result is the same options object `forRoot` takes; its `inject`s are resolved
by Nest before it runs.

## Lifecycle

`TopicGuardService implements OnModuleDestroy`. On shutdown it calls the pg bundle's
`close()` — the pool the *wiring factory* built (`pg:` path) ends with the app. A `stores:`
bundle **you** passed is never touched: the umbrella doesn't re-expose it, so your storage
keeps your lifetime. In-memory boots have nothing to close.

## The service surface

| Member | Meaning |
| --- | --- |
| `check({ text, identityKey, agent?, sessionId? })` | One turn through the cascade → `Verdict`. Registry-validated when `agents` is configured. |
| `mode(agent)` | The agent's effective mode (store's TTL-cached resolve, `defaultMode` included). |
| `setMode(agent, mode)` | Runtime per-agent flip — `"shadow"`, `"enforce"` or `"disabled"`. |
| `status()` | One row per configured agent: `{ agent, mode, updatedAt? }`. Absent rows report `defaultMode` (not the store's silent fallback), and `updatedAt` is present only where the store records write time (pg), absent where it doesn't (memory). |
| `copy` | The resolved `{ redirect, block }` refusal copy. |

## Refusal copy

`DEFAULT_REDIRECT_COPY` / `DEFAULT_BLOCK_COPY` ship as plain, domain-neutral constants; `copy`
in the options replaces either half. **The package only ships words** — synthesizing the
reply, streaming it, marking the conversation are consumer-side concerns, exactly like the
verdict execution itself.

## What this package deliberately does not do

- **No controller, no routes.** `forRoot`'s DynamicModule carries no `controllers` — the
  operator surfaces (status, mode flip) are an opt-in controller you register behind your
  own auth. Nothing is ever auto-registered.
- **No `CanActivate` guard** — decided at the design level; a guard turns a verdict into a
  blanket 403 and loses the redirect/block distinction the cascade computes.
- **No re-wiring of the cascade in DI form.** The module wraps `createAsguardWiring` — the
  umbrella is the tested wiring; every behavior it has ships here for free.
- **No auth** anywhere in the package.

## Storage

Same three inlets as the umbrella, passed straight through: nothing (in-memory reference
stores — right for a shadow-mode start), `stores:` (a vendor-neutral bundle you built, e.g.
`createPgStores()`), or `pg:` (the shipped plugin's one-liner; the umbrella builds,
provisions and wires the bundle, fail-open per storage-pg's boot contract). `pg` and
`stores` are mutually exclusive — the umbrella enforces it.

## Peer dependencies

`@nestjs/common ^11` and `reflect-metadata` (any Nest 11 app already has both). The
decorator flags live in this package's tsconfig only; your app needs nothing special.

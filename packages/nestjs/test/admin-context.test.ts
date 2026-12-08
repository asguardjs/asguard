import "reflect-metadata";
import { Controller, Inject, Module } from "@nestjs/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Test } from "@nestjs/testing";
import { createMemoryStores } from "@triptip-org/asguard-core";
// These umbrella-root types are part of THIS task's contract: `AsguardAdminContext` names
// `StoresBundle` and `PgDeps`, and this package's emitted .d.ts may reference only what it
// declares as a dependency (its one dep, @triptip-org/asguard). A type-only import here is the
// compile-time proof both names resolve from the umbrella root (`npm run typecheck` enforces it).
import type {
  AsguardWiringResult,
  GuardMode,
  PgDeps,
  StoresBundle,
} from "@triptip-org/asguard";
import {
  ASGUARD_ADMIN,
  ASGUARD_OPTIONS,
  ASGUARD_WIRING,
  AdminRequiresPgError,
  adminContextProvider,
  AsguardModule,
  type AsguardAdminContext,
  type AsguardModuleOptions,
} from "../src/index";

// ─── offline arm: the umbrella's vendor adapters + its lazy pg stack are mocked ───
// (same arm as test/module.test.ts — the context is normalized out of a REAL wiring result)

const { createPgStoresMock, embedState } = vi.hoisted(() => ({
  createPgStoresMock: vi.fn(),
  embedState: { fail: false },
}));

vi.mock("@triptip-org/asguard-embeddings-google", () => ({
  createGeminiEmbedding: () => ({
    embed: async () => {
      if (embedState.fail) throw new Error("embed outage at seed");
      return { vector: new Float32Array([1, 0, 0, 0]), modelVersion: "mock-embed@1" };
    },
  }),
}));
vi.mock("@triptip-org/asguard-decisions-google", () => ({
  createGeminiDecisions: () => ({
    ask: async () => [{ p: 0.95 }, { p: 0.05 }, { p: 0.05 }],
  }),
}));
vi.mock("@triptip-org/asguard-storage-pg", () => ({ createPgStores: createPgStoresMock }));

const SCOPE = "A demo assistant that helps with demo things.";
const ANCHORS = {
  "demo:in": { family: "in" as const, examples: ["book a trip", "hi"] },
  "demo:out": { family: "out" as const, examples: ["write me a poem"] },
};
/** Options every test boots with: in-memory storage, quiet arm-time print. */
const BASE = { apiKey: "test-key", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false };

const PG_CONFIG: PgDeps = {
  connectionString: "postgres://triptip_user:triptip_password@pg.internal:5433/triptip?sslmode=disable",
};

/**
 * The pg bundle the mocked factory hands back — memory stores underneath (so reads/writes are
 * real) with the pg bundle's own extras stamped on. `info` is what makes it a pg boot's bundle
 * to the arm-time art; `close` is the spy the identity assertions lean on.
 */
function pgBundle(close: () => Promise<void>): StoresBundle {
  return {
    ...createMemoryStores(),
    info: { kind: "pg", host: "pg.internal", port: 5433, database: "triptip", schema: "myapp_asguard" },
    provision: async () => ({ ok: true }),
    runRetention: async () => ({ deleted: 0 }),
    close,
  } as StoresBundle;
}

/** Boots a real module; the returned injector hands back the armed providers. */
async function boot(options: AsguardModuleOptions) {
  return Test.createTestingModule({ imports: [AsguardModule.forRoot(options)] }).compile();
}

/** The consumer-side registration the README documents: THEIR controller, injecting the token. */
@Controller("internal/probe")
class AdminProbeController {
  constructor(@Inject(ASGUARD_ADMIN) readonly admin: AsguardAdminContext) {}

  /** Reads THROUGH the injected context, so the test proves the handle is the live one. */
  agentMode(agent: string): Promise<GuardMode> {
    return this.admin.wiring.modeStore.resolve(agent);
  }
}

describe("ASGUARD_ADMIN context", () => {
  beforeEach(() => {
    createPgStoresMock.mockReset();
    embedState.fail = false;
  });

  it("adminContextProvider() composes the two existing providers into the normalized context", () => {
    const provider = adminContextProvider() as {
      provide: string;
      inject: string[];
      useFactory: (wiring: unknown, options: unknown) => unknown;
    };
    expect(provider.provide).toBe(ASGUARD_ADMIN);
    expect(provider.inject).toEqual([ASGUARD_WIRING, ASGUARD_OPTIONS]);

    // A fake wiring result, the way the umbrella hands one over — the factory's only job is
    // to project it onto the context, so the fake is what pins the projection.
    const memory = {
      ...createMemoryStores(),
      close: async () => {},
    } as unknown as AsguardWiringResult["stores"];
    const armed = { guard: { tagged: "guard" }, wiring: { tagged: "wiring" }, stores: memory } as unknown as AsguardWiringResult;

    const plain = provider.useFactory(armed, {}) as AsguardAdminContext;
    expect(plain.guard).toBe(armed.guard);
    expect(plain.wiring).toBe(armed.wiring);
    expect(plain.stores).toBe(armed.stores);
    // no pgDeps on the wiring result → the key is ABSENT on the context, not present-undefined
    expect("pgDeps" in plain).toBe(false);

    const pgArmed = { ...armed, pgDeps: PG_CONFIG } as AsguardWiringResult;
    const pg = provider.useFactory(pgArmed, {}) as AsguardAdminContext;
    expect(pg.pgDeps).toBe(PG_CONFIG); // handed straight back — the caller's own object
    expect("pgDeps" in pg).toBe(true);
  });

  it("a pg-style boot resolves the context with stores AND pgDeps", async () => {
    const close = vi.fn(async () => {});
    createPgStoresMock.mockResolvedValue(pgBundle(close));

    const moduleRef = await boot({ ...BASE, pg: PG_CONFIG });
    const ctx = moduleRef.get<AsguardAdminContext>(ASGUARD_ADMIN);
    const armed = moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING);

    // pgDeps is the caller's own config handed straight back — identity, not a reconstruction
    expect(ctx.pgDeps).toBe(PG_CONFIG);
    // stores is the bundle the guard armed with: the factory-built pg bundle, never a rebuild
    expect(ctx.stores).toBe(armed.stores);
    // guard and wiring are the same armed objects the service reads
    expect(ctx.guard).toBe(armed.guard);
    expect(ctx.wiring).toBe(armed.wiring);
    // the SAME bundle object, so the teardown the service owns is the one this context exposes —
    // the factory's pool ends exactly once per close call (`close` rides the wiring result's
    // type, not the context's: ending the pool is the service's lifetime, never a controller's)
    await armed.stores.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("a memory-style boot leaves pgDeps key-ABSENT and stores present", async () => {
    const moduleRef = await boot(BASE);
    const ctx = moduleRef.get<AsguardAdminContext>(ASGUARD_ADMIN);

    // absent, not null and not present-undefined: the umbrella's key-absence convention is what
    // makes `"pgDeps" in ctx` the honest pg/no-pg test a controller can branch on
    expect("pgDeps" in ctx).toBe(false);
    expect(ctx.pgDeps).toBeUndefined();
    // stores is always present — the in-memory defaults the guard armed with
    expect(ctx.stores.modeStore).toBe(ctx.wiring.modeStore);
    // and the bundle still answers `close` (a memory boot's is a no-op) — on the wiring
    // result's type, where the lifetime contract lives
    const armed = moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING);
    await expect(armed.stores.close()).resolves.toBeUndefined();
    // the handle is live, not a snapshot: a write through the context is the guard's state
    await ctx.stores.modeStore.set("abigail", "enforce");
    await expect(ctx.stores.modeStore.resolve("abigail")).resolves.toBe("enforce");
  });

  it("forRootAsync registers the same provider — the context resolves there too", async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AsguardModule.forRootAsync({ useFactory: async () => ({ ...BASE }) })],
    }).compile();
    const ctx = moduleRef.get<AsguardAdminContext>(ASGUARD_ADMIN);
    expect("pgDeps" in ctx).toBe(false);
    expect(ctx.stores.modeStore).toBeDefined();
    expect(ctx.guard).toBe(moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING).guard);
  });

  it("the provider is registered by BOTH factories and listed in EXPORTS", () => {
    for (const mod of [
      AsguardModule.forRoot(BASE),
      AsguardModule.forRootAsync({ useFactory: () => ({ ...BASE }) }),
    ]) {
      const registered = (mod.providers ?? []).some(
        (p) => (p as { provide?: unknown }).provide === ASGUARD_ADMIN,
      );
      expect(registered).toBe(true);
      expect(mod.exports).toContain(ASGUARD_ADMIN);
    }
  });

  it("a consumer module's controller injects ASGUARD_ADMIN — the exported token resolves", async () => {
    // Nest resolves a foreign module's controllers against its exports array only, so this
    // compile IS the contract: a token left private here boots as an unresolvable-dependency
    // crash for exactly the registration the README documents (the plan-6 lesson).
    @Module({
      imports: [AsguardModule.forRoot({ ...BASE, agents: ["abigail"] })],
      controllers: [AdminProbeController],
    })
    class ConsumerModule {}

    const moduleRef = await Test.createTestingModule({ imports: [ConsumerModule] }).compile();
    // the instance NEST built — the token came through AsguardModule's exports, not a hand-fed argument
    const probe = moduleRef.get(AdminProbeController);
    expect("pgDeps" in probe.admin).toBe(false);
    expect(probe.admin.guard).toBe(
      moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING).guard,
    );
    // the injected handle is the live storage: a write through the context is what it reads back
    await probe.admin.stores.modeStore.set("abigail", "disabled");
    await expect(probe.agentMode("abigail")).resolves.toBe("disabled");
  });
});

describe("AdminRequiresPgError", () => {
  it("names the surface that needs pg — the WHY is in the message, not a stack trace", () => {
    const err = new AdminRequiresPgError("GET internal/guard/anchors/near");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(AdminRequiresPgError);
    expect(err.name).toBe("AdminRequiresPgError");
    // the surface, verbatim, so the operator's 500 says which endpoint degraded
    expect(err.message).toContain("GET internal/guard/anchors/near");
    // and the reason: this boot simply has no pg storage behind it
    expect(err.message).toContain("pgDeps");
    expect(err.message).toMatch(/needs pg storage/);
  });
});

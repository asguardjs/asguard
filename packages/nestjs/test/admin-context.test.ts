import "reflect-metadata";
import { Controller, Inject, Module } from "@nestjs/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Test } from "@nestjs/testing";
import { createMemoryStores } from "@asguardjs/asguard-core";
// Type-only import proving both umbrella-root names resolve from the umbrella root (the
// package's one dep is @asguardjs/asguard); `npm run typecheck` enforces it.
import type {
  AsguardWiringResult,
  GuardMode,
  PgDeps,
  StoresBundle,
} from "@asguardjs/asguard";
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

const { createPgStoresMock, embedState } = vi.hoisted(() => ({
  createPgStoresMock: vi.fn(),
  embedState: { fail: false },
}));

vi.mock("@asguardjs/asguard-embeddings-google", () => ({
  createGeminiEmbedding: () => ({
    embed: async () => {
      if (embedState.fail) throw new Error("embed outage at seed");
      return { vector: new Float32Array([1, 0, 0, 0]), modelVersion: "mock-embed@1" };
    },
  }),
}));
vi.mock("@asguardjs/asguard-decisions-google", () => ({
  // the umbrella's default line is google-v2; v1 is only built on the explicit downgrade
  createGeminiDecisions: () => ({
    ask: async () => [{ p: 0.95 }, { p: 0.05 }, { p: 0.05 }],
  }),
  createGeminiDecisionsV2: () => ({
    ask: async () => [{ p: 0.95 }, { p: 0.05 }, { p: 0.05 }],
  }),
  // the default composition seeds the v2 bands over DEFAULT_CONFIG
  SUGGESTED_THRESHOLDS_V2: { llmAllow: 0.8, llmBlock: 0.3 },
}));
vi.mock("@asguardjs/asguard-storage-pg", () => ({
  createPgStores: createPgStoresMock,
  // the schema constant the admin context normalizes against; the real one is storage-pg's
  DEFAULT_PG_SCHEMA: "asguard",
}));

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

/** The mocked pg factory's bundle: real memory stores under the pg extras; `close` is the spy. */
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

  /** Reads through the injected context, so the test proves the handle is the live one. */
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

    const memory = {
      ...createMemoryStores(),
      close: async () => {},
    } as unknown as AsguardWiringResult["stores"];
    const armed = { guard: { tagged: "guard" }, wiring: { tagged: "wiring" }, stores: memory } as unknown as AsguardWiringResult;

    const plain = provider.useFactory(armed, {}) as AsguardAdminContext;
    expect(plain.guard).toBe(armed.guard);
    expect(plain.wiring).toBe(armed.wiring);
    expect(plain.stores).toBe(armed.stores);
    // absent options.schema normalizes to storage-pg's default — the reads must name the schema
    // the bundle actually provisioned under, so the default is the PROVIDER's job, not a read's
    expect(plain.schema).toBe("asguard");
    // no pgDeps on the wiring result → the key is ABSENT on the context, not present-undefined
    expect("pgDeps" in plain).toBe(false);

    const pgArmed = { ...armed, pgDeps: PG_CONFIG } as AsguardWiringResult;
    const pg = provider.useFactory(pgArmed, {}) as AsguardAdminContext;
    expect(pg.pgDeps).toBe(PG_CONFIG);
    expect("pgDeps" in pg).toBe(true);

    // a consumer's own schema rides through verbatim
    const custom = provider.useFactory(armed, { schema: "myapp" }) as AsguardAdminContext;
    expect(custom.schema).toBe("myapp");
  });

  it("a pg-style boot resolves the context with stores AND pgDeps", async () => {
    const close = vi.fn(async () => {});
    createPgStoresMock.mockResolvedValue(pgBundle(close));

    const moduleRef = await boot({ ...BASE, pg: PG_CONFIG });
    const ctx = moduleRef.get<AsguardAdminContext>(ASGUARD_ADMIN);
    const armed = moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING);

    // pgDeps is the caller's own config, handed straight back
    expect(ctx.pgDeps).toBe(PG_CONFIG);
    expect(ctx.stores).toBe(armed.stores);
    expect(ctx.guard).toBe(armed.guard);
    expect(ctx.wiring).toBe(armed.wiring);
    // the schema the bundle was built with is normalized onto the context — the same default
    // createPgStores applies when no schema is named
    expect(ctx.schema).toBe("asguard");
    // `close` rides the wiring result's type, not the context's: ending the pool is the
    // service's lifetime, never a controller's
    await armed.stores.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("a pg-style boot with its own schema puts THAT schema on the context", async () => {
    const close = vi.fn(async () => {});
    createPgStoresMock.mockResolvedValue(pgBundle(close));

    const moduleRef = await boot({ ...BASE, pg: PG_CONFIG, schema: "myapp" });
    const ctx = moduleRef.get<AsguardAdminContext>(ASGUARD_ADMIN);
    // the value the consumer configured — the reads must go where the tables were made
    expect(ctx.schema).toBe("myapp");
    const armed = moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING);
    await armed.stores.close();
  });

  it("a memory-style boot leaves pgDeps key-ABSENT and stores present", async () => {
    const moduleRef = await boot(BASE);
    const ctx = moduleRef.get<AsguardAdminContext>(ASGUARD_ADMIN);

    // absent, not null and not present-undefined: the umbrella's key-absence convention is what
    // makes `"pgDeps" in ctx` the honest pg/no-pg test a controller can branch on
    expect("pgDeps" in ctx).toBe(false);
    expect(ctx.pgDeps).toBeUndefined();
    // the schema is always present — a memory boot never reads, but the projection is total
    expect(ctx.schema).toBe("asguard");
    expect(ctx.stores.modeStore).toBe(ctx.wiring.modeStore);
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
    // Nest resolves a foreign module's controllers against its exports array only, so a token
    // left private here is an unresolvable-dependency crash — the registration the README documents.
    @Module({
      imports: [AsguardModule.forRoot({ ...BASE, agents: ["abigail"] })],
      controllers: [AdminProbeController],
    })
    class ConsumerModule {}

    const moduleRef = await Test.createTestingModule({ imports: [ConsumerModule] }).compile();
    const probe = moduleRef.get(AdminProbeController);
    expect("pgDeps" in probe.admin).toBe(false);
    expect(probe.admin.guard).toBe(
      moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING).guard,
    );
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
    expect(err.message).toContain("GET internal/guard/anchors/near");
    expect(err.message).toContain("pgDeps");
    expect(err.message).toMatch(/needs pg storage/);
  });
});

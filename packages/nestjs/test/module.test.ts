import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Module } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createMemoryStores, type StoresBundle } from "@asguardjs/asguard-core";
import {
  ASGUARD_OPTIONS,
  ASGUARD_WIRING,
  AsguardModule,
  GuardAdminController,
  TopicGuardService,
  DEFAULT_REDIRECT_COPY,
  DEFAULT_BLOCK_COPY,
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
  DEFAULT_PG_SCHEMA: "asguard",   // the admin context normalizes options.schema against it
}));

const SCOPE = "A demo assistant that helps with demo things.";
const ANCHORS = {
  "demo:in": { family: "in" as const, examples: ["book a trip", "hi"] },
  "demo:out": { family: "out" as const, examples: ["write me a poem"] },
};
/** Options every test boots with: in-memory storage, quiet arm-time print. */
const BASE = { apiKey: "test-key", scope: SCOPE, anchors: ANCHORS, printConfigOnArm: false };

const PG_CONFIG = {
  connectionString: "postgres://triptip_user:triptip_password@pg.internal:5433/triptip?sslmode=disable",
};

/** The pg bundle the mocked factory hands back — `close` is the spy the lifecycle test asserts on. */
function pgBundle(close: () => Promise<void>): StoresBundle {
  return {
    ...createMemoryStores(),
    info: { kind: "pg", host: "pg.internal", port: 5433, database: "triptip", schema: "myapp_asguard" },
    provision: async () => ({ ok: true }),
    runRetention: async () => ({ deleted: 0 }),
    close,
  } as StoresBundle;
}

// Boots a real module with the cascade armed: compile() is where the async wiring provider
// resolves — no createNestApplication, which would need an HTTP platform this package lacks.
async function boot(options: AsguardModuleOptions) {
  const moduleRef = await Test.createTestingModule({ imports: [AsguardModule.forRoot(options)] }).compile();
  return { moduleRef, service: moduleRef.get(TopicGuardService) };
}

describe("AsguardModule", () => {
  beforeEach(() => {
    createPgStoresMock.mockReset();
    embedState.fail = false;
  });

  it("forRoot arms the cascade — the service injects and checks work", async () => {
    const { service } = await boot(BASE);
    const verdict = await service.check({ text: "book a trip", identityKey: "u1" });
    expect(verdict.action).toBe("allow");
    expect(verdict.modality).toBe("text");
    // the shipped copy is the resolved default pair, read-only for the consumer's synthesis
    expect(service.copy).toEqual({ redirect: DEFAULT_REDIRECT_COPY, block: DEFAULT_BLOCK_COPY });
    await service.onModuleDestroy(); // in-memory: nothing factory-owned to close

    const custom = await boot({ ...BASE, copy: { redirect: "R", block: "B" } });
    expect(custom.service.copy).toEqual({ redirect: "R", block: "B" });
  });

  it("the async provider is awaited — a seed rejection is a boot error", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    embedState.fail = true; // the seed's embed call dies
    try {
      const moduleRef = Test.createTestingModule({
        imports: [AsguardModule.forRootAsync({ useFactory: async () => ({ ...BASE }) })],
      });
      const failure = await moduleRef.compile().then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("embed outage at seed");
    } finally {
      embedState.fail = false;
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("OnModuleDestroy closes factory-owned pools; injected stores survive", async () => {
    // The mock mirrors storage-pg's close contract: a factory-owned pool ends through pg-pool's
    // end(), which REJECTS a second call and has no once-guard — so this pins what the real
    // store does, not an idempotence nothing promises.
    let ended = false;
    const close = vi.fn(async () => {
      if (ended) throw new Error("Called end on pool more than once");
      ended = true;
    });
    createPgStoresMock.mockResolvedValue(pgBundle(close));

    const { service } = await boot({ ...BASE, pg: PG_CONFIG });
    expect(createPgStoresMock).toHaveBeenCalledTimes(1); // the pool was the factory's to build
    await service.onModuleDestroy();
    expect(close).toHaveBeenCalledTimes(1);

    // the service's contract is "forward each destroy to the bundle's close" — deliberately
    // narrower than idempotence: Nest invokes the hook once per shutdown; repeats are pg-pool's
    // business, not hidden or retried here
    await expect(service.onModuleDestroy()).rejects.toThrow(/more than once/);
    expect(close).toHaveBeenCalledTimes(2); // still exactly one end() per destroy call

    // an injected bundle is wrapped in a no-op `close`: the service's destroy reaches nothing
    // of the caller's, so the caller's lifetime stands and repeated destroys are trivially safe
    const injectedClose = vi.fn(async () => {});
    const injected = { ...createMemoryStores(), close: injectedClose } as unknown as Partial<StoresBundle>;
    const injectedBoot = await boot({ ...BASE, stores: injected });
    await injectedBoot.service.onModuleDestroy();
    await injectedBoot.service.onModuleDestroy();
    expect(injectedClose).not.toHaveBeenCalled();
  });

  it("the registry validates check()", async () => {
    const { service } = await boot({ ...BASE, agents: ["abigail"] });
    await expect(service.check({ text: "book a trip", identityKey: "u1" })).rejects.toThrow(/abigail/);
    await expect(
      service.check({ text: "book a trip", identityKey: "u1", agent: "someone-else" }),
    ).rejects.toThrow(/abigail/);

    // no registry configured → any agent passes
    const open = await boot(BASE);
    const verdict = await open.service.check({ text: "book a trip", identityKey: "u1", agent: "whoever" });
    expect(verdict.action).toBe("allow");
  });

  it("mode()/setMode()/status() delegate through the wiring's ModeStore", async () => {
    const { service } = await boot({ ...BASE, agents: ["abigail", "zoe"], mode: "shadow" });
    await expect(service.mode("abigail")).resolves.toBe("shadow");
    await service.setMode("abigail", "enforce");
    await expect(service.mode("abigail")).resolves.toBe("enforce");

    const rows = await service.status();
    expect(rows).toEqual([
      { agent: "abigail", mode: "enforce" },
      { agent: "zoe", mode: "shadow" },
    ]);
    // the memory reference records no write time, so updatedAt is ABSENT — pg's rows carry it
    for (const row of rows) expect("updatedAt" in row).toBe(false);
  });

  it("status()'s absent-row fallback is the store's resolve — the mode check() enforces", async () => {
    // storage-pg's bundle has a `defaultMode` option the umbrella never forwards, so a storage
    // arm's fallback is the STORE's resolve while the creation `mode` says otherwise — status
    // must report what the guard actually enforces, agreeing with `mode()` over the config.
    const shadowFallbackStore = createMemoryStores({ defaultMode: "shadow" }).modeStore;
    const { service } = await boot({
      ...BASE,
      mode: "enforce",
      agents: ["abigail"],
      stores: { modeStore: shadowFallbackStore },
    });
    await expect(service.mode("abigail")).resolves.toBe("shadow"); // what check() enforces
    await expect(service.status()).resolves.toEqual([{ agent: "abigail", mode: "shadow" }]);
    // a pinned row is still the pinned value — peek's answer, never a second resolve
    await service.setMode("abigail", "disabled");
    await expect(service.status()).resolves.toEqual([{ agent: "abigail", mode: "disabled" }]);
  });

  it("the README shape boots: forRoot + the consumer's GuardAdminController compile together", async () => {
    // The controller is registered in the CONSUMER's module, so Nest can only satisfy it from
    // the dynamic module's EXPORTS — compile() walks the injector path hand-construction never does.
    const moduleRef = await Test.createTestingModule({
      imports: [AsguardModule.forRoot({ ...BASE, agents: ["abigail"] })],
      controllers: [GuardAdminController],
    }).compile();

    expect(moduleRef.get(TopicGuardService)).toBeInstanceOf(TopicGuardService);
    expect(moduleRef.get(ASGUARD_OPTIONS)).toEqual({ ...BASE, agents: ["abigail"] });
    expect(moduleRef.get(ASGUARD_WIRING).wiring.modeStore).toBeDefined();
    const controller = moduleRef.get(GuardAdminController);
    await expect(controller.status()).resolves.toEqual([{ agent: "abigail", mode: "shadow" }]);
  });

  it("forRootAsync resolves its inject args into the factory — and the controller boots too", async () => {
    const FAKE_CONFIG = "ASGUARD_TEST_CONFIG";
    const FAKE_CFG = { key: "cfg-key", agent: "abigail" };
    // the factory's `inject` resolves out of forRootAsync's own IMPORTS — the ConfigModule shape
    @Module({
      providers: [{ provide: FAKE_CONFIG, useValue: FAKE_CFG }],
      exports: [{ provide: FAKE_CONFIG, useValue: FAKE_CFG }],
    })
    class FakeConfigModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [
        FakeConfigModule,
        AsguardModule.forRootAsync({
          imports: [FakeConfigModule],
          inject: [FAKE_CONFIG],
          useFactory: (cfg: { key: string; agent: string }): AsguardModuleOptions =>
            ({ ...BASE, apiKey: cfg.key, agents: [cfg.agent] }),
        }),
      ],
      controllers: [GuardAdminController],
    }).compile();

    expect(moduleRef.get(ASGUARD_OPTIONS)).toEqual({ ...BASE, apiKey: "cfg-key", agents: ["abigail"] });
    await expect(moduleRef.get(GuardAdminController).status()).resolves.toEqual([
      { agent: "abigail", mode: "shadow" },
    ]);
  });

  it("forRoot registers no controllers", () => {
    // the zero-routes guarantee: the operator endpoints are opt-in, mounted behind the consumer's auth
    const mod = AsguardModule.forRoot(BASE);
    expect("controllers" in mod).toBe(false);
    expect(mod.controllers ?? []).toHaveLength(0);
    const async = AsguardModule.forRootAsync({ useFactory: () => ({ ...BASE }) });
    expect("controllers" in async).toBe(false);
    expect(async.controllers ?? []).toHaveLength(0);
  });
});

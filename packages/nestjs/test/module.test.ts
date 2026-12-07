import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Module } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createMemoryStores, type StoresBundle } from "@triptip-org/asguard-core";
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

// ─── offline arm: the umbrella's vendor adapters + its lazy pg stack are mocked ───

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

/**
 * Boots a real module and returns the service with the cascade armed. `compile()` is where the
 * async wiring provider resolves (test 2 pins that), so the service it hands back is armed —
 * no `createNestApplication`, which would need an HTTP platform this package doesn't carry.
 */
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
    // the shipped copy is the resolved default pair, exposed read-only for the consumer's
    // synthesis (this package ships words, never the execution)
    expect(service.copy).toEqual({ redirect: DEFAULT_REDIRECT_COPY, block: DEFAULT_BLOCK_COPY });
    await service.onModuleDestroy(); // in-memory: nothing factory-owned to close

    // the consumer's own voice: either half of the shipped pair is replaceable in the options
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
    // the seed rejection IS the boot error — nothing escaped as a stray rejection
    expect(unhandled).toEqual([]);
  });

  it("OnModuleDestroy closes factory-owned pools; injected stores survive", async () => {
    // storage-pg's close contract (create-pg-stores.ts): `close: async () => { if (ownsPool)
    // await pool.end(); }` — an injected pool is a no-op-resolve, a factory-owned pool is ended
    // through pg-pool's `end()`, which REJECTS a second call ("Called end on pool more than
    // once") and has no once-guard of storage-pg's own. The mock mirrors that, so what this
    // test pins is what the real store does — not an idempotence nothing promises.
    let ended = false;
    const close = vi.fn(async () => {
      if (ended) throw new Error("Called end on pool more than once");
      ended = true;
    });
    createPgStoresMock.mockResolvedValue(pgBundle(close));

    const { service } = await boot({ ...BASE, pg: PG_CONFIG });
    expect(createPgStoresMock).toHaveBeenCalledTimes(1); // the pool was the factory's to build
    // the hook Nest calls on shutdown — the factory-built pool ends here, exactly once
    await service.onModuleDestroy();
    expect(close).toHaveBeenCalledTimes(1);

    // The service's own contract is "forward each destroy to the bundle's close" — narrower
    // than idempotence, and deliberately so: Nest invokes this hook once per shutdown, so the
    // repeat never happens in an app, and what a repeat does is storage-pg's business (pg-pool
    // rejects it; this package neither hides that nor retries it).
    await expect(service.onModuleDestroy()).rejects.toThrow(/more than once/);
    expect(close).toHaveBeenCalledTimes(2); // still exactly one end() per destroy call

    // a `stores` bundle the consumer passed is never the factory's: the wiring re-exposes the
    // bundle the guard armed with, but an injected one wrapped in a no-op `close` — so the
    // service's destroy reaches nothing of the caller's and the caller's lifetime stands.
    // Repeated destroys are trivially safe here — there is nothing to reach.
    const injectedClose = vi.fn(async () => {});
    const injected = { ...createMemoryStores(), close: injectedClose } as unknown as Partial<StoresBundle>;
    const injectedBoot = await boot({ ...BASE, stores: injected });
    await injectedBoot.service.onModuleDestroy();
    await injectedBoot.service.onModuleDestroy();
    expect(injectedClose).not.toHaveBeenCalled();
  });

  it("the registry validates check()", async () => {
    const { service } = await boot({ ...BASE, agents: ["abigail"] });
    // no agent at all → caller bug, loud, naming the configured registry
    await expect(service.check({ text: "book a trip", identityKey: "u1" })).rejects.toThrow(/abigail/);
    // an unknown agent → the same loud rejection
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

    // status lists the CONFIGURED registry, absent rows at the config's defaultMode
    const rows = await service.status();
    expect(rows).toEqual([
      { agent: "abigail", mode: "enforce" },
      { agent: "zoe", mode: "shadow" },
    ]);
    // the memory reference records no write time, so updatedAt is ABSENT — not null, not a
    // fabricated now. pg's rows are the ones that carry it.
    for (const row of rows) expect("updatedAt" in row).toBe(false);
  });

  it("status()'s absent-row fallback is the store's resolve — the mode check() enforces", async () => {
    // A storage arm's mode store carries no creation mode: storage-pg's bundle has a
    // `defaultMode` option the umbrella never forwards, so its fallback is "shadow" while
    // `config.defaultMode` (the creation `mode`) says "enforce". The operator surface must
    // report what the guard actually enforces, so an unpinned agent falls through to the
    // STORE's resolve — agreeing with `mode()`, not with the config's field.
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
    // The controller injects ASGUARD_OPTIONS, and it is registered in the CONSUMER's module —
    // so Nest can only satisfy its constructor from the dynamic module's EXPORTS. compile()
    // instantiates every controller, which is exactly the injector path the by-hand
    // construction in test/admin-controller.test.ts never walks.
    const moduleRef = await Test.createTestingModule({
      imports: [AsguardModule.forRoot({ ...BASE, agents: ["abigail"] })],
      controllers: [GuardAdminController],
    }).compile();

    expect(moduleRef.get(TopicGuardService)).toBeInstanceOf(TopicGuardService);
    expect(moduleRef.get(ASGUARD_OPTIONS)).toEqual({ ...BASE, agents: ["abigail"] });
    expect(moduleRef.get(ASGUARD_WIRING).wiring.modeStore).toBeDefined();
    // the instance NEST built — the controller's own DI surface, no hand-fed arguments
    const controller = moduleRef.get(GuardAdminController);
    await expect(controller.status()).resolves.toEqual([{ agent: "abigail", mode: "shadow" }]);
  });

  it("forRootAsync resolves its inject args into the factory — and the controller boots too", async () => {
    const FAKE_CONFIG = "ASGUARD_TEST_CONFIG";
    const FAKE_CFG = { key: "cfg-key", agent: "abigail" };
    // a consumer-shaped config module: the factory's `inject` is resolved out of the modules
    // forRootAsync IMPORTS — the ConfigModule shape, not the root test module's own providers.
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

    // the factory received the injected provider, not undefined: a dropped `inject:` hands the
    // factory nothing and this boot dies inside the factory instead of reaching the service
    expect(moduleRef.get(ASGUARD_OPTIONS)).toEqual({ ...BASE, apiKey: "cfg-key", agents: ["abigail"] });
    await expect(moduleRef.get(GuardAdminController).status()).resolves.toEqual([
      { agent: "abigail", mode: "shadow" },
    ]);
  });

  it("forRoot registers no controllers", () => {
    // the zero-routes guarantee, pinned structurally: the operator endpoints are an opt-in
    // controller the consumer mounts behind their own auth — never auto-registered here
    const mod = AsguardModule.forRoot(BASE);
    expect("controllers" in mod).toBe(false);
    expect(mod.controllers ?? []).toHaveLength(0);
    const async = AsguardModule.forRootAsync({ useFactory: () => ({ ...BASE }) });
    expect("controllers" in async).toBe(false);
    expect(async.controllers ?? []).toHaveLength(0);
  });
});

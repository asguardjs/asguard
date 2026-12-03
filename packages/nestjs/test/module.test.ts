import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Test } from "@nestjs/testing";
import { createMemoryStores, type StoresBundle } from "@triptip-org/asguard-core";
import {
  AsguardModule,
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
    const close = vi.fn(async () => {});
    createPgStoresMock.mockResolvedValue(pgBundle(close));

    const { service } = await boot({ ...BASE, pg: PG_CONFIG });
    expect(createPgStoresMock).toHaveBeenCalledTimes(1); // the pool was the factory's to build
    // the hook Nest calls on shutdown — the factory-built pool ends here
    await service.onModuleDestroy();
    expect(close).toHaveBeenCalledTimes(1);
    // a second destroy call is safe — idempotence is storage-pg's own close contract
    await expect(service.onModuleDestroy()).resolves.toBeUndefined();

    // a `stores` bundle the consumer passed is never the factory's: the wiring does not
    // re-expose it, so the service's destroy reaches nothing and the caller's lifetime stands
    const injectedClose = vi.fn(async () => {});
    const injected = { ...createMemoryStores(), close: injectedClose } as unknown as Partial<StoresBundle>;
    const injectedBoot = await boot({ ...BASE, stores: injected });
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

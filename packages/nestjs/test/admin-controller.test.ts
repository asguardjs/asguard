import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import { createMemoryStores } from "@triptip-org/asguard-core";
import {
  ASGUARD_OPTIONS,
  AsguardModule,
  GuardAdminController,
  TopicGuardService,
  type AsguardModuleOptions,
} from "../src/index";

// ─── offline arm: the umbrella's vendor adapters + its lazy pg stack are mocked ───
// (same arm as test/module.test.ts — the controller is built over a real, armed service)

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

/**
 * Boots a real module (cascade armed over the in-memory reference stores) and builds the
 * controller DIRECTLY from the resolved service + options — no HTTP platform, no route
 * registration. The decorators carry compile-level metadata; what a test can exercise is the
 * methods, and instantiating by hand is what pins the constructor's DI surface.
 */
async function boot(options: AsguardModuleOptions) {
  const moduleRef = await Test.createTestingModule({ imports: [AsguardModule.forRoot(options)] }).compile();
  const controller = new GuardAdminController(
    moduleRef.get(TopicGuardService),
    moduleRef.get(ASGUARD_OPTIONS),
  );
  return { moduleRef, service: moduleRef.get(TopicGuardService), controller };
}

describe("GuardAdminController", () => {
  beforeEach(() => {
    createPgStoresMock.mockReset();
    embedState.fail = false;
  });

  it("GET status lists the registry agents with their modes", async () => {
    const { controller, service } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    // an absent row reports the config's defaultMode — the service's registry-based status
    await expect(controller.status()).resolves.toEqual([{ agent: "abigail", mode: "shadow" }]);
    // and it is the live view: a flip shows up on the next read
    await service.setMode("abigail", "enforce");
    await expect(controller.status()).resolves.toEqual([{ agent: "abigail", mode: "enforce" }]);
  });

  it("GET mode/:agent returns the row", async () => {
    const { controller, service } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    await expect(controller.mode("abigail")).resolves.toEqual({ agent: "abigail", mode: "shadow" });
    await service.setMode("abigail", "disabled");
    await expect(controller.mode("abigail")).resolves.toEqual({ agent: "abigail", mode: "disabled" });
  });

  it("POST mode flips one agent — previous/current/appliedAt present", async () => {
    const { controller, service } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    const { results } = await controller.setMode({ agent: "abigail", mode: "enforce" });
    expect(results).toHaveLength(1);
    expect(results[0].agent).toBe("abigail");
    expect(results[0].previous).toBe("shadow");
    expect(results[0].current).toBe("enforce");
    expect(results[0].appliedAt).toBeInstanceOf(Date);
    // the flip actually landed
    await expect(service.mode("abigail")).resolves.toBe("enforce");
  });

  it("POST mode 'all' fans out over the registry — one result per configured agent", async () => {
    const { controller, service } = await boot({
      ...BASE,
      agents: ["abigail", "zoe"],
      mode: "shadow",
    });
    const { results } = await controller.setMode({ agent: "all", mode: "enforce" });
    // registry order, one entry each — and each carries its own before/after
    expect(results.map((r) => r.agent)).toEqual(["abigail", "zoe"]);
    for (const flip of results) {
      expect(flip.previous).toBe("shadow");
      expect(flip.current).toBe("enforce");
      expect(flip.appliedAt).toBeInstanceOf(Date);
    }
    await expect(service.mode("abigail")).resolves.toBe("enforce");
    await expect(service.mode("zoe")).resolves.toBe("enforce");
  });

  it("POST mode 'all' with no registry configured → throws naming the registry requirement", async () => {
    const { controller } = await boot(BASE); // no `agents`
    await expect(controller.setMode({ agent: "all", mode: "enforce" })).rejects.toThrow(/registry/);
    await expect(controller.setMode({ agent: "all", mode: "enforce" })).rejects.toThrow(/agents/);
  });

  it("POST mode with an unknown single agent → throws naming the configured agents", async () => {
    const { controller } = await boot({ ...BASE, agents: ["abigail"], mode: "shadow" });
    await expect(controller.setMode({ agent: "someone-else", mode: "enforce" })).rejects.toThrow(
      /abigail/,
    );
  });

  it("POST mode 'all' with an empty registry is rejected too", async () => {
    const { controller } = await boot({ ...BASE, agents: [], mode: "shadow" });
    await expect(controller.setMode({ agent: "all", mode: "enforce" })).rejects.toThrow(/registry/);
  });
});

describe("GuardAdminController route metadata", () => {
  /**
   * The direct-instantiation style above can't see decorators, and a controller without route
   * metadata registers as a silent no-route class — every endpoint 404s. So the decorator
   * surface is pinned here, the way Nest itself discovers routes: PATH_METADATA / METHOD_METADATA
   * on the class (the prefix) and on each prototype method (path + verb).
   */
  it("declares the routes a consumer's controllers array discovers", () => {
    expect(Reflect.getMetadata(PATH_METADATA, GuardAdminController)).toBe("internal/guard");

    // Nest stores route metadata on the handler function itself (`descriptor.value`), not on the
    // `(target, key)` pair — the same lookup its own router does to discover routes.
    const proto = GuardAdminController.prototype as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const route = (method: string) => ({
      path: Reflect.getMetadata(PATH_METADATA, proto[method]),
      verb: Reflect.getMetadata(METHOD_METADATA, proto[method]),
    });
    expect(route("status")).toEqual({ path: "status", verb: RequestMethod.GET });
    expect(route("mode")).toEqual({ path: "mode/:agent", verb: RequestMethod.GET });
    expect(route("setMode")).toEqual({ path: "mode", verb: RequestMethod.POST });
  });
});

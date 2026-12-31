import "reflect-metadata";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Test } from "@nestjs/testing";
import { type StoredBands, type ThresholdStore } from "@asguardjs/asguard-core";
import type { AsguardWiringResult } from "@asguardjs/asguard";
import {
  AdminRequiresPgError,
  ASGUARD_WIRING,
  AsguardModule,
  TopicGuardService,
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

/** The config globals, pinned explicitly per boot: `judgeBands` is the config's llmAllow/llmBlock
 *  pair, so every "default"-source assertion names numbers THIS file chose, not the v2 seed's. */
const GLOBALS: StoredBands = { llmAllow: 0.85, llmBlock: 0.25 };
/** The same pair in the umbrella's own `judgeBands` shape — that option takes `{allow, block}`. */
const GLOBAL_JUDGE_BANDS = { allow: GLOBALS.llmAllow, block: GLOBALS.llmBlock };
const BANDS: StoredBands = { llmAllow: 0.9, llmBlock: 0.35 };

// Boots a real module with the cascade armed over the in-memory reference stores: the threshold
// methods read the armed wiring (config, threshold store, refresh hook), so the harness hands the
// wiring result out too — a spy needs the very object the service calls through (`armed.wiring`
// is the wiring, `armed.stores` the bundle).
async function boot(options: AsguardModuleOptions) {
  const moduleRef = await Test.createTestingModule({ imports: [AsguardModule.forRoot(options)] }).compile();
  return {
    moduleRef,
    service: moduleRef.get(TopicGuardService),
    armed: moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING),
  };
}

/** A threshold store with no `peek` — the port's optional operator read is absent, exactly what a
 *  third-party pre-API implementer ships. Resolve is the only read it offers. */
function peekLessStore(rows: Record<string, StoredBands>): ThresholdStore {
  return {
    resolve: async (agent) => rows[agent],
    set: async (agent, bands) => {
      rows[agent] = bands;
    },
    remove: async (agent) => {
      delete rows[agent];
    },
  };
}

describe("TopicGuardService thresholds", () => {
  beforeEach(() => {
    createPgStoresMock.mockReset();
    embedState.fail = false;
  });

  // ─── precedence: what `thresholds()` reports, and where it says it came from ───

  it("a stored row wins over a constructor entry — source \"stored\" with the stored pair", async () => {
    const { service, armed } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      thresholdsByAgent: { abigail: { llmAllow: 0.6, llmBlock: 0.2 } },
    });
    // seeded straight through the store, so the read test is independent of the write path
    await armed.stores.thresholdStore!.set("abigail", BANDS);
    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.9,
      llmBlock: 0.35,
      source: "stored",
    });
  });

  it("a peek-less store reads through resolve — still source \"stored\"", async () => {
    const { service } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      stores: { thresholdStore: peekLessStore({ abigail: BANDS }) },
    });
    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.9,
      llmBlock: 0.35,
      source: "stored",
    });
  });

  it("a constructor entry carrying llmAllow — source \"constructor\"", async () => {
    const { service } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      thresholdsByAgent: { abigail: { llmAllow: 0.6, llmBlock: 0.2 } },
    });
    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.6,
      llmBlock: 0.2,
      source: "constructor",
    });
  });

  it("an override entry that carries no llmAllow is not a constructor threshold — source \"default\"", async () => {
    const { service } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      thresholdsByAgent: { abigail: { tauPass: 0.95 } },
    });
    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.85,
      llmBlock: 0.25,
      source: "default",
    });
  });

  it("no entry and no row — source \"default\" at the config globals; reads are open, so an unregistered agent gets the same honesty", async () => {
    const { service } = await boot({ ...BASE, agents: ["abigail"], judgeBands: GLOBAL_JUDGE_BANDS });
    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.85,
      llmBlock: 0.25,
      source: "default",
    });
    await expect(service.thresholds("nobody")).resolves.toEqual({
      agent: "nobody",
      llmAllow: 0.85,
      llmBlock: 0.25,
      source: "default",
    });
  });

  // ─── the writes ───

  it("setThresholds reports previous → current, refreshes the cascade's threshold cache, and reads back as stored", async () => {
    const { moduleRef, service, armed } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
    });
    const refresh = vi.spyOn(armed.wiring, "refreshThresholds");

    // nothing stored yet → `previous` is the effective pair the config was banding with
    await expect(service.setThresholds("abigail", BANDS)).resolves.toEqual([
      { agent: "abigail", previous: GLOBALS, current: BANDS },
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith("abigail");
    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.9,
      llmBlock: 0.35,
      source: "stored",
    });

    // a second write's `previous` is the row that was there — not the config's
    const NARROWER: StoredBands = { llmAllow: 0.7, llmBlock: 0.1 };
    await expect(service.setThresholds("abigail", NARROWER)).resolves.toEqual([
      { agent: "abigail", previous: BANDS, current: NARROWER },
    ]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("setThresholds \"all\" fans the registry in order — one entry and one refresh per agent", async () => {
    const { service, armed } = await boot({
      ...BASE,
      agents: ["abigail", "zoe"],
      judgeBands: GLOBAL_JUDGE_BANDS,
    });
    const refresh = vi.spyOn(armed.wiring, "refreshThresholds");

    await expect(service.setThresholds("all", BANDS)).resolves.toEqual([
      { agent: "abigail", previous: GLOBALS, current: BANDS },
      { agent: "zoe", previous: GLOBALS, current: BANDS },
    ]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenNthCalledWith(1, "abigail");
    expect(refresh).toHaveBeenNthCalledWith(2, "zoe");
    await expect(service.thresholds("abigail")).resolves.toMatchObject({ source: "stored" });
    await expect(service.thresholds("zoe")).resolves.toMatchObject({ source: "stored" });
  });

  it("setThresholds \"all\" with no registry configured → the fan-out error, naming the registry and `agents`", async () => {
    const { service } = await boot(BASE); // no `agents`
    await expect(service.setThresholds("all", BANDS)).rejects.toThrow(/registry/);
    await expect(service.setThresholds("all", BANDS)).rejects.toThrow(/agents/);
  });

  it("an empty registry refuses \"all\" too", async () => {
    const { service } = await boot({ ...BASE, agents: [], judgeBands: GLOBAL_JUDGE_BANDS });
    await expect(service.setThresholds("all", BANDS)).rejects.toThrow(/registry/);
  });

  // ─── validation before any write ───

  it("llmAllow === llmBlock is refused before any write", async () => {
    const { service, armed } = await boot({ ...BASE, agents: ["abigail"], judgeBands: GLOBAL_JUDGE_BANDS });
    const store = armed.stores.thresholdStore!;
    const set = vi.spyOn(store, "set");
    await expect(service.setThresholds("abigail", { llmAllow: 0.5, llmBlock: 0.5 })).rejects.toThrow(
      /llmAllow must exceed llmBlock/,
    );
    await expect(service.setThresholds("abigail", { llmAllow: 0.5, llmBlock: 0.5 })).rejects.toThrow(
      /\[0, 1\]/,
    );
    expect(set).not.toHaveBeenCalled();
    await expect(service.thresholds("abigail")).resolves.toMatchObject({ source: "default" });
  });

  it("llmAllow < llmBlock is refused before any write", async () => {
    const { service, armed } = await boot({ ...BASE, agents: ["abigail"], judgeBands: GLOBAL_JUDGE_BANDS });
    const store = armed.stores.thresholdStore!;
    const set = vi.spyOn(store, "set");
    await expect(service.setThresholds("abigail", { llmAllow: 0.2, llmBlock: 0.6 })).rejects.toThrow(
      /llmAllow must exceed llmBlock/,
    );
    expect(set).not.toHaveBeenCalled();
  });

  it("a band out of range (1.1) is refused before any write", async () => {
    const { service, armed } = await boot({ ...BASE, agents: ["abigail"], judgeBands: GLOBAL_JUDGE_BANDS });
    const store = armed.stores.thresholdStore!;
    const set = vi.spyOn(store, "set");
    await expect(service.setThresholds("abigail", { llmAllow: 1.1, llmBlock: 0.2 })).rejects.toThrow(
      /\[0, 1\]/,
    );
    expect(set).not.toHaveBeenCalled();
  });

  it("the inclusive bounds are legal — llmAllow 1, llmBlock 0", async () => {
    const { service } = await boot({ ...BASE, agents: ["abigail"], judgeBands: GLOBAL_JUDGE_BANDS });
    await expect(service.setThresholds("abigail", { llmAllow: 1, llmBlock: 0 })).resolves.toEqual([
      { agent: "abigail", previous: GLOBALS, current: { llmAllow: 1, llmBlock: 0 } },
    ]);
  });

  it("a bad pair under \"all\" writes nothing — validation precedes the whole fan-out", async () => {
    const { service, armed } = await boot({
      ...BASE,
      agents: ["abigail", "zoe"],
      judgeBands: GLOBAL_JUDGE_BANDS,
    });
    const store = armed.stores.thresholdStore!;
    const set = vi.spyOn(store, "set");
    await expect(service.setThresholds("all", { llmAllow: 0.1, llmBlock: 0.9 })).rejects.toThrow(
      /llmAllow must exceed llmBlock/,
    );
    expect(set).not.toHaveBeenCalled();
    await expect(service.thresholds("abigail")).resolves.toMatchObject({ source: "default" });
    await expect(service.thresholds("zoe")).resolves.toMatchObject({ source: "default" });
  });

  it("a write for an agent outside the registry is refused — set and remove both", async () => {
    const { service, armed } = await boot({ ...BASE, agents: ["abigail"], judgeBands: GLOBAL_JUDGE_BANDS });
    const store = armed.stores.thresholdStore!;
    const set = vi.spyOn(store, "set");
    const remove = vi.spyOn(store, "remove");
    await expect(service.setThresholds("zoe", BANDS)).rejects.toThrow(/abigail/);
    await expect(service.removeThresholds("zoe")).rejects.toThrow(/abigail/);
    expect(set).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  // ─── the un-pin ───

  it("removeThresholds unpins the agent — the config layer shows through again", async () => {
    const { service, armed } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      thresholdsByAgent: { abigail: { llmAllow: 0.6, llmBlock: 0.2 } },
    });
    await service.setThresholds("abigail", BANDS);
    await expect(service.thresholds("abigail")).resolves.toMatchObject({ source: "stored" });

    await expect(service.removeThresholds("abigail")).resolves.toBeUndefined();
    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.6,
      llmBlock: 0.2,
      source: "constructor",
    });
    await expect(service.storedThresholds()).resolves.toEqual([]);
  });

  it("removeThresholds refreshes the cascade's threshold cache too, and an un-pinned agent removes silently", async () => {
    const { service, armed } = await boot({ ...BASE, agents: ["abigail"], judgeBands: GLOBAL_JUDGE_BANDS });
    const refresh = vi.spyOn(armed.wiring, "refreshThresholds");
    await service.setThresholds("abigail", BANDS);
    await service.removeThresholds("abigail");
    expect(refresh).toHaveBeenNthCalledWith(2, "abigail"); // 1: the set, 2: the remove
    // the port's contract: an agent with no row deletes nothing and resolves
    await expect(service.removeThresholds("abigail")).resolves.toBeUndefined();
  });

  // ─── the stored-rows list ───

  it("storedThresholds lists exactly the registry agents that have rows, updatedAt included", async () => {
    const { service } = await boot({
      ...BASE,
      agents: ["abigail", "zoe"],
      judgeBands: GLOBAL_JUDGE_BANDS,
    });
    await service.setThresholds("abigail", BANDS);
    await service.setThresholds("zoe", { llmAllow: 0.95, llmBlock: 0.4 });

    const rows = await service.storedThresholds();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      agent: "abigail",
      llmAllow: 0.9,
      llmBlock: 0.35,
      updatedAt: expect.any(Date),
    });
    expect(rows[1]).toEqual({
      agent: "zoe",
      llmAllow: 0.95,
      llmBlock: 0.4,
      updatedAt: expect.any(Date),
    });
  });

  it("a peek-less store lists the rows it has, without an updatedAt", async () => {
    const { service } = await boot({
      ...BASE,
      agents: ["abigail", "zoe"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      stores: { thresholdStore: peekLessStore({ zoe: BANDS }) },
    });
    await expect(service.storedThresholds()).resolves.toEqual([
      { agent: "zoe", llmAllow: 0.9, llmBlock: 0.35 },
    ]);
  });

  it("storedThresholds prefers the store's own listing — an ORPHAN row (an agent in no registry) still shows", async () => {
    const { moduleRef, service } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
    });
    // seeded straight through the store: "zoe" is pinned in the store but sits in NO registry —
    // an override whose agent left the registry must stay discoverable, not vanish behind the
    // registry the boot happens to carry today
    const store = moduleRef.get<AsguardWiringResult>(ASGUARD_WIRING).stores.thresholdStore!;
    await store.set("abigail", BANDS);
    await store.set("zoe", { llmAllow: 0.2, llmBlock: 0.9 });

    const rows = await service.storedThresholds();
    expect(rows.map((row) => row.agent)).toEqual(["abigail", "zoe"]);
    expect(rows[1]).toEqual({
      agent: "zoe",
      llmAllow: 0.2,
      llmBlock: 0.9,
      updatedAt: expect.any(Date),
    });
  });

  it("a store without list falls back to the registry derivation — and its blind spot shows", async () => {
    const { service } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      // peek-less AND list-less: a pre-API third-party store. The registry is the only
      // enumeration it offers, so the orphan row in it is invisible here — named, not hidden.
      stores: {
        thresholdStore: {
          resolve: async (agent) => (agent === "abigail" ? BANDS : undefined),
          set: async () => {},
          remove: async () => {},
        },
      },
    });
    await expect(service.storedThresholds()).resolves.toEqual([
      { agent: "abigail", llmAllow: 0.9, llmBlock: 0.35 },
    ]);
  });

  // ─── the no-store rule: GET stays honest, writes fail loud ───

  it("no wired store: thresholds answers from config, storedThresholds is empty, writes throw AdminRequiresPgError", async () => {
    // an explicit nil, not an omitted `stores:` — through the umbrella an omitted field inherits
    // the memory reference, so this is the only shape that reaches the no-store branch
    const { service } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      stores: { thresholdStore: undefined },
    });

    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.85,
      llmBlock: 0.25,
      source: "default",
    });
    await expect(service.storedThresholds()).resolves.toEqual([]);

    await expect(service.setThresholds("abigail", BANDS)).rejects.toBeInstanceOf(AdminRequiresPgError);
    await expect(service.setThresholds("abigail", BANDS)).rejects.toThrow(/setThresholds/);
    await expect(service.removeThresholds("abigail")).rejects.toBeInstanceOf(AdminRequiresPgError);
    // "all" needs the store just as much as a single agent
    await expect(service.setThresholds("all", BANDS)).rejects.toBeInstanceOf(AdminRequiresPgError);
  });

  it("no wired store: a constructor entry still reports source \"constructor\" — the honest config answer", async () => {
    const { service } = await boot({
      ...BASE,
      agents: ["abigail"],
      judgeBands: GLOBAL_JUDGE_BANDS,
      thresholdsByAgent: { abigail: { llmAllow: 0.6, llmBlock: 0.2 } },
      stores: { thresholdStore: undefined },
    });
    await expect(service.thresholds("abigail")).resolves.toEqual({
      agent: "abigail",
      llmAllow: 0.6,
      llmBlock: 0.2,
      source: "constructor",
    });
  });
});

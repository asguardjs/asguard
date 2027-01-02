import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG, resolveThresholds,
  type StoredBands, type ThresholdStore,
  type TopicGuardConfig, type ThresholdOverrides,
} from "../src/types";

/**
 * resolveThresholds is the per-agent threshold contract; the orchestrator consults it per check
 * and hands the result to the legs (pinned behaviorally in orchestrator.test.ts), so these tests
 * pin the resolution rules themselves.
 */

// Non-default globals, so a value that passes through is distinguishable from a coincidence.
const config = (thresholdsByAgent?: Record<string, ThresholdOverrides>): TopicGuardConfig => ({
  ...DEFAULT_CONFIG,
  tauPass: 0.7, tauBlock: 0.6, margin: 0.1, llmAllow: 0.75, llmBlock: 0.25,
  ...(thresholdsByAgent === undefined ? {} : { thresholdsByAgent }),
});

describe("resolveThresholds", () => {
  it("a per-agent entry wins over the globals, key by key", () => {
    const resolved = resolveThresholds(
      config({ abigail: { tauPass: 0.9, tauBlock: 0.55, margin: 0.2, llmAllow: 0.85, llmBlock: 0.2 } }),
      "abigail",
    );
    expect(resolved).toEqual({ tauPass: 0.9, tauBlock: 0.55, margin: 0.2, llmAllow: 0.85, llmBlock: 0.2 });
  });

  it("a partial override merges over the globals — unset keys fall through", () => {
    const resolved = resolveThresholds(config({ abigail: { tauPass: 0.95 } }), "abigail");
    expect(resolved).toEqual({
      tauPass: 0.95,                                                // overridden
      tauBlock: 0.6, margin: 0.1, llmAllow: 0.75, llmBlock: 0.25,   // globals
    });
  });

  it("an unknown agent resolves to pure globals", () => {
    const resolved = resolveThresholds(config({ abigail: { tauPass: 0.95 } }), "abigail_itinerary");
    expect(resolved).toEqual({ tauPass: 0.7, tauBlock: 0.6, margin: 0.1, llmAllow: 0.75, llmBlock: 0.25 });
  });

  it("no thresholdsByAgent at all resolves to pure globals", () => {
    const resolved = resolveThresholds(config(), "abigail");
    expect(resolved).toEqual({ tauPass: 0.7, tauBlock: 0.6, margin: 0.1, llmAllow: 0.75, llmBlock: 0.25 });
  });

  it("is pure — the config is never mutated and the answer is a fresh object", () => {
    const cfg = config({ abigail: { tauPass: 0.95 } });
    resolveThresholds(cfg, "abigail");
    expect(cfg.thresholdsByAgent).toEqual({ abigail: { tauPass: 0.95 } });   // untouched
    expect(resolveThresholds(cfg, "abigail")).not.toBe(cfg.thresholdsByAgent?.abigail);   // a copy
  });
});

/**
 * ThresholdStore is the operator-writable per-agent override of the two judge bands; the
 * orchestrator caches in front of it (pinned in orchestrator.test.ts). These tests pin the
 * port shape: a literal satisfies it with and without the optional peek — the compile itself
 * is the assertion, so they run under `npm run typecheck` too.
 */
describe("ThresholdStore", () => {
  const bands: StoredBands = { llmAllow: 0.85, llmBlock: 0.25 };

  it("a three-method literal satisfies the port — peek optional, like ModeStore's", async () => {
    const store: ThresholdStore = {
      resolve: async (agent) => (agent === "abigail" ? bands : undefined),
      set: async () => {},
      remove: async () => {},
    };
    await expect(store.resolve("abigail")).resolves.toEqual(bands);
    await expect(store.resolve("abigail_itinerary")).resolves.toBeUndefined();
  });

  it("peek returns the raw bands plus their write time — the operator-surface read", async () => {
    const updatedAt = new Date(0);
    const store: ThresholdStore = {
      resolve: async () => undefined,
      set: async () => {},
      remove: async () => {},
      peek: async () => ({ llmAllow: bands.llmAllow, llmBlock: bands.llmBlock, updatedAt }),
    };
    expect(await store.peek?.("abigail")).toEqual({ llmAllow: 0.85, llmBlock: 0.25, updatedAt });
  });

  it("a literal without list still satisfies the port — the listing is optional, like peek", () => {
    // The compile IS the assertion: a pre-API third-party store keeps satisfying the port.
    const store: ThresholdStore = {
      resolve: async () => undefined,
      set: async () => {},
      remove: async () => {},
    };
    expect(store.list).toBeUndefined(); // absent, not present-and-broken
  });

  it("list hands back every row with its agent — the registry-blind operator listing", async () => {
    const store: ThresholdStore = {
      resolve: async () => undefined,
      set: async () => {},
      remove: async () => {},
      // an agent no registry contains: exactly the row a registry-driven enumeration cannot see
      list: async () => [{ agent: "retired_bot", llmAllow: bands.llmAllow, llmBlock: bands.llmBlock }],
    };
    await expect(store.list!()).resolves.toEqual([
      { agent: "retired_bot", llmAllow: 0.85, llmBlock: 0.25 },
    ]);
  });
});

describe("DEFAULT_CONFIG.thresholdCacheTtlMs", () => {
  it("defaults to two minutes", () => {
    expect(DEFAULT_CONFIG.thresholdCacheTtlMs).toBe(120_000);
  });
});

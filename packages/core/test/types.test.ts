import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG, resolveThresholds,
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

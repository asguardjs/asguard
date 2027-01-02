import { describe, it, expect } from "vitest";
import { DEFAULT_CONFIG, REDIRECT_REASON, BLOCK_REASON } from "../src/types";

describe("DEFAULT_CONFIG", () => {
  it("carries the spec defaults", () => {
    expect(DEFAULT_CONFIG).toMatchObject({
      tauPass: 0.82, tauBlock: 0.82, margin: 0.15,
      llmAllow: 0.8, llmBlock: 0.3,
      shortMessageWordLimit: 6, contextTurns: 4,
      driftStreakThreshold: 3, driftBlockHours: 24,
      timeoutEmbedMs: 300, timeoutDecisionsMs: 1500,
      // a file turn's judge round-trip (upload + prefill) is seconds — the text budget's 1500
      // would fail-open every real multimodal turn
      timeoutDecisionsFileMs: 10_000,
      cacheMaxEntries: 5000, cacheTtlMs: 3_600_000, modeCacheTtlMs: 15_000, thresholdCacheTtlMs: 120_000,
      defaultMode: "shadow",
      // file turns stay telemetry-only until multimodal calibration exists
      multimodalEnforce: false,
    });
    expect(DEFAULT_CONFIG.questions).toHaveLength(3);
    // per-agent thresholds are contract-only: the singleton carries no map of its own
    expect(DEFAULT_CONFIG.thresholdsByAgent).toBeUndefined();
  });
  it("is frozen — the shared singleton (and its questions tuple) cannot be mutated", () => {
    expect(Object.isFrozen(DEFAULT_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_CONFIG.questions)).toBe(true);
    // ESM runs in strict mode, so a write to a frozen object throws rather than failing silently
    expect(() => {
      (DEFAULT_CONFIG as { tauPass: number }).tauPass = 9;   // deliberately type-unsafe: the point
    }).toThrow(TypeError);
    expect(() => {
      // the element write is deliberately type-unsafe (that is what the test proves), so the
      // double cast is the narrowest way past the readonly tuple while keeping the assertion
      (DEFAULT_CONFIG.questions as unknown as string[])[0] = "rewritten";
    }).toThrow(TypeError);
    expect(DEFAULT_CONFIG.tauPass).toBe(0.82);
  });
  it("scripted reasons are constants", () => {
    expect(REDIRECT_REASON).toBe("OFF_TOPIC");
    expect(BLOCK_REASON).toBe("DRIFT_BLOCK");
  });
});

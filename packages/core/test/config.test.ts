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
      cacheMaxEntries: 5000, cacheTtlMs: 3_600_000, modeCacheTtlMs: 15_000,
      defaultMode: "shadow",
    });
    expect(DEFAULT_CONFIG.questions).toHaveLength(3);
  });
  it("scripted reasons are constants", () => {
    expect(REDIRECT_REASON).toBe("OFF_TOPIC");
    expect(BLOCK_REASON).toBe("DRIFT_BLOCK");
  });
});

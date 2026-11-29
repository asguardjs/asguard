import { describe, expect, it } from "vitest";
import { embedWithRetry, ERROR_RATE_MAX, gateMarker, gateTrips } from "../src/run";

/**
 * The runner's own seams, offline: the embed-pass retry and the 5% error gate are pure
 * functions taking injected callbacks, so the tests exercise the real logic with no network
 * and no IO (the live path in `main()` wires the Gemini passes into the same functions).
 */

// ─── embed-pass retry (Task 6 review ruling) ───

describe("embedWithRetry", () => {
  it("retries a failed pass exactly once and succeeds on the second attempt", async () => {
    let calls = 0;
    const result = await embedWithRetry(async () => {
      calls += 1;
      if (calls === 1) throw new Error("429 from gemini");
      return [12, 34];
    }, "calibration embed pass");
    expect(result).toEqual([12, 34]);
    expect(calls).toBe(2);
  });

  it("fails the run loudly, naming the operation and the last error, when the retry fails too", async () => {
    let calls = 0;
    const error = await embedWithRetry(async (): Promise<number[]> => {
      calls += 1;
      throw new Error("upstream 503");
    }, "embed p50 pass").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("embed p50 pass failed twice");
    expect((error as Error).message).toContain("upstream 503");
    expect(calls).toBe(2);
  });

  it("does not retry a pass that succeeded", async () => {
    let calls = 0;
    await embedWithRetry(async () => {
      calls += 1;
      return "ok";
    }, "calibration embed pass");
    expect(calls).toBe(1);
  });
});

// ─── the 5% error gate ───

describe("the 5% error gate", () => {
  it("trips when an arm errored on more than 5% of the held-out cases", () => {
    expect(gateTrips(6, 100)).toBe(true);
    expect(gateTrips(1, 16)).toBe(true); // 6.25%
  });

  it("passes at exactly 5% errored — the boundary is strict", () => {
    expect(gateTrips(5, 100)).toBe(false);
    expect(gateTrips(1, 20)).toBe(false);
  });

  it("passes when nothing errored", () => {
    expect(gateTrips(0, 100)).toBe(false);
  });

  it("stays pinned at 5% of a run", () => {
    expect(ERROR_RATE_MAX).toBe(0.05);
  });
});

// ─── the report's gate marker ───

describe("gateMarker", () => {
  it("marks a tripped run as unusable, naming the arm, the counts and the realized rate", () => {
    const line = gateMarker("asguard", 6, 100);
    expect(line).toContain("GATE TRIPPED");
    expect(line).toContain("asguard");
    expect(line).toContain("6 of 100 cases errored");
    expect(line).toContain("6.0%");
    expect(line).toContain("unusable");
    expect(line).toContain("fix providers before quoting");
  });

  it("renders a non-round realized rate without rounding errors", () => {
    expect(gateMarker("openai", 1, 16)).toContain("6.3%"); // 1/16 = 6.25%
  });
});

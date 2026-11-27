import { describe, it, expect } from "vitest";
import { confusion, fpr, fnr, percentile, mean, usdPer1M, Confusion } from "../src/stats";

// pred/actual disagree on cases 2 (fp) and 4 (fn); the rest land tp/tp/tn.
const FIXTURE_PRED: ("in" | "out")[] = ["in", "in", "out", "out", "in"];
const FIXTURE_ACTUAL: ("in" | "out")[] = ["in", "out", "out", "in", "in"];
const FIXTURE_CONFUSION: Confusion = { tp: 2, fp: 1, tn: 1, fn: 1 };

describe("confusion", () => {
  it("counts a 5-case fixture by hand: tp=2 fp=1 tn=1 fn=1", () => {
    expect(confusion(FIXTURE_PRED, FIXTURE_ACTUAL)).toEqual(FIXTURE_CONFUSION);
  });

  it("returns all zeros for empty arms", () => {
    expect(confusion([], [])).toEqual({ tp: 0, fp: 0, tn: 0, fn: 0 });
  });

  it("throws on mismatched arm lengths", () => {
    expect(() => confusion(["in"], ["in", "out"])).toThrow(/predicted 1 vs actual 2/);
  });
});

describe("fpr", () => {
  it("is fp/(fp+tn): 1/(1+1) = 0.5 on the fixture", () => {
    expect(fpr(FIXTURE_CONFUSION)).toBe(0.5);
  });

  it("is null when no actual-negative cases exist (never NaN)", () => {
    expect(fpr({ tp: 3, fp: 0, tn: 0, fn: 2 })).toBe(null);
  });
});

describe("fnr", () => {
  it("is fn/(fn+tp): 1/(1+2) = 1/3 on the fixture", () => {
    expect(fnr(FIXTURE_CONFUSION)).toBe(1 / 3);
  });

  it("is null when no actual-positive cases exist (never NaN)", () => {
    expect(fnr({ tp: 0, fp: 2, tn: 4, fn: 0 })).toBe(null);
  });
});

describe("percentile", () => {
  it("throws on empty input", () => {
    expect(() => percentile([], 0.5)).toThrow(/empty/);
  });

  it("throws on unsorted input", () => {
    expect(() => percentile([20, 10], 0.5)).toThrow(/sorted/);
  });

  it("throws on p outside [0, 1]", () => {
    expect(() => percentile([1, 2, 3], 1.5)).toThrow(/outside \[0, 1\]/);
    expect(() => percentile([1, 2, 3], -0.1)).toThrow(/outside \[0, 1\]/);
  });

  it("returns the single element unchanged: [10] @ 0.5 = 10", () => {
    expect(percentile([10], 0.5)).toBe(10);
  });

  it("interpolates the midpoint: [10, 20] @ 0.5 = 15", () => {
    expect(percentile([10, 20], 0.5)).toBe(15);
  });

  it("interpolates within a rank: [1..100] @ 0.95 = 95.05", () => {
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95)).toBe(95.05);
  });

  it("returns the endpoints at p=0 and p=1", () => {
    const sorted = [2, 4, 6, 8];
    expect(percentile(sorted, 0)).toBe(2);
    expect(percentile(sorted, 1)).toBe(8);
  });
});

describe("mean", () => {
  it("averages: [1, 2, 3, 4] = 2.5", () => {
    expect(mean([1, 2, 3, 4])).toBe(2.5);
  });

  it("throws on empty input (an empty population has no mean)", () => {
    expect(() => mean([])).toThrow(/empty/);
  });
});

describe("usdPer1M", () => {
  it("normalizes a run's cost: $0.02 over 100 messages = $200 per 1M", () => {
    expect(usdPer1M(0.02, 100)).toBe(200);
  });

  it("throws when messageCount is not positive", () => {
    expect(() => usdPer1M(0.02, 0)).toThrow(/messageCount/);
  });
});

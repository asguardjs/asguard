import { describe, it, expect } from "vitest";
import { MIN_ROWS_PER_CLASS, fitJudge, judgeDistribution, type JudgePairSample } from "../src/judge-calibrate";
import { percentile } from "../src/stats";

/** Fixture shorthand — arg order mirrors the sample shape: ts, label, p. */
const sample = (ts: number, label: "allow" | "redirect", p: number): JudgePairSample => ({ ts, label, p });

const ascending = (a: number, b: number) => a - b;

// The fit window carries 200 allow rows sweeping p over i/200 (0 → 0.995) and 100 redirect rows
// sweeping 0.5 → 0.995; the held-out window (ts ≥ 300) carries rows parked on both sides of both
// bands. 2nd percentile of the allow arm sits at rank 0.02·199 = 3.98 → 0.015 + 0.98·0.005 =
// 0.0199; 98th percentile of the redirect arm at rank 0.98·99 = 97.02 → 0.985 + 0.02·0.005 =
// 0.9851. Held-out: 40 allow @0.5 and 10 redirect @0.6 land inside their bands (correct); 20
// allow @0.005 and 5 redirect @0.999 fall in the middle band (abstain).
const MAIN: JudgePairSample[] = [
  ...Array.from({ length: 200 }, (_, i) => sample(i, "allow", i / 200)),
  ...Array.from({ length: 100 }, (_, j) => sample(200 + j, "redirect", 0.5 + j / 200)),
  ...Array.from({ length: 40 }, (_, k) => sample(300 + k, "allow", 0.5)),
  ...Array.from({ length: 20 }, (_, k) => sample(340 + k, "allow", 0.005)),
  ...Array.from({ length: 10 }, (_, k) => sample(360 + k, "redirect", 0.6)),
  ...Array.from({ length: 5 }, (_, k) => sample(370 + k, "redirect", 0.999)),
];

// Fit-window rows are flat at 0.2 (allow) and 0.8 (redirect), so llmAllow and llmBlock land
// exactly on those values; the held-out window sits on the OPPOSITE side of each band — allow
// @0.1 and redirect @0.9, i.e. middle-band abstains — plus five rows per class inside their
// bands. If held-out rows leaked into the fit, llmAllow would drop to 0.1 and llmBlock rise to
// 0.9, flipping the 40 abstains to correct: this fixture is the split-purity detector.
const SPLIT: JudgePairSample[] = [
  ...Array.from({ length: 100 }, (_, i) => sample(i, "allow", 0.2)),
  ...Array.from({ length: 100 }, (_, j) => sample(100 + j, "redirect", 0.8)),
  ...Array.from({ length: 20 }, (_, k) => sample(200 + k, "allow", 0.1)),
  ...Array.from({ length: 5 }, (_, k) => sample(220 + k, "allow", 0.3)),
  ...Array.from({ length: 20 }, (_, k) => sample(225 + k, "redirect", 0.9)),
  ...Array.from({ length: 5 }, (_, k) => sample(245 + k, "redirect", 0.7)),
];

// Held-out rows sitting exactly ON the fitted thresholds: `>=` for the allow leg and `<=` for the
// redirect leg put them inside their bands, so a strict comparison would abstain all 50 of them.
// The held-out window is 50 rows because the fit split must clear the floor on both classes.
const BOUNDARY: JudgePairSample[] = [
  ...Array.from({ length: 100 }, (_, i) => sample(i, "allow", 0.2)),
  ...Array.from({ length: 100 }, (_, j) => sample(100 + j, "redirect", 0.8)),
  ...Array.from({ length: 25 }, (_, k) => sample(200 + k, "allow", 0.2)),
  ...Array.from({ length: 25 }, (_, k) => sample(225 + k, "redirect", 0.8)),
];

// One row short of the floor on one class only — the other arm is well past it (141 redirect rows
// in the fit split), so a refusal must name the deficient class, not whichever the check hit.
const SHORT_ALLOW: JudgePairSample[] = [
  ...Array.from({ length: 99 }, (_, i) => sample(i, "allow", 0.5 + i / 100)),
  ...Array.from({ length: 200 }, (_, j) => sample(99 + j, "redirect", 0.9 - j / 400)),
];

const SHORT_REDIRECT: JudgePairSample[] = [
  ...Array.from({ length: 200 }, (_, i) => sample(i, "allow", 0.1 + i / 400)),
  ...Array.from({ length: 99 }, (_, j) => sample(200 + j, "redirect", 0.5 + j / 100)),
];

/** The allow/redirect p arms of a fixture's fit window (the first `Math.ceil(n·0.8)` rows by ts). */
const fitArms = (samples: JudgePairSample[]) => {
  const ordered = [...samples].sort((a, b) => a.ts - b.ts).slice(0, Math.ceil(samples.length * 0.8));
  return {
    allow: ordered.filter((s) => s.label === "allow").map((s) => s.p).sort(ascending),
    redirect: ordered.filter((s) => s.label === "redirect").map((s) => s.p).sort(ascending),
  };
};

// A stride-7 walk is a genuine permutation of the 375-row fixture (gcd(7, 375) = 1) and not the
// identity, so it scrambles ts order without touching any row's ts.
const STRIDED = MAIN.map((_, i) => MAIN[(i * 7) % MAIN.length]);

describe("MIN_ROWS_PER_CLASS", () => {
  it("is the documented 100-row floor — numbers from scraps would lie", () => {
    expect(MIN_ROWS_PER_CLASS).toBe(100);
  });
});

describe("fitJudge — quantile fit", () => {
  it("fits llmAllow = 2nd percentile of the fit window's allow p (≈ 0.0199, interpolated)", () => {
    expect(fitJudge(MAIN).llmAllow).toBeCloseTo(0.0199, 10);
    expect(fitJudge(MAIN).llmAllow).toBe(percentile(fitArms(MAIN).allow, 0.02));
  });

  it("fits llmBlock = 98th percentile of the fit window's redirect p (≈ 0.9851)", () => {
    expect(fitJudge(MAIN).llmBlock).toBeCloseTo(0.9851, 10);
    expect(fitJudge(MAIN).llmBlock).toBe(percentile(fitArms(MAIN).redirect, 0.98));
  });

  it("reports the fit-split class counts, not the whole input's", () => {
    expect(fitJudge(MAIN)).toMatchObject({ fitAllowN: 200, fitRedirectN: 100 });
    expect(fitJudge(SPLIT)).toMatchObject({ fitAllowN: 100, fitRedirectN: 100 });
  });

  it("takes exactly one argument — the sample array itself (in-sample discipline)", () => {
    expect(fitJudge.length).toBe(1);
  });

  it("leaves the caller's array untouched — reads nothing it does not copy first", () => {
    const rows = [...MAIN];
    fitJudge(rows);
    expect(rows).toEqual(MAIN);
  });
});

describe("fitJudge — held-out scoring", () => {
  it("classifies a known majority of the held-out window correctly", () => {
    // 50 of the 75 held-out rows sit inside their bands; the other 25 abstain.
    expect(fitJudge(MAIN).heldOut).toEqual({ allowN: 60, redirectN: 15, correct: 50, abstain: 25 });
  });

  it("counts middle-band rows as abstain — neither correct nor wrong, reported separately", () => {
    const heldOut = fitJudge(SPLIT).heldOut;
    expect(heldOut).toEqual({ allowN: 25, redirectN: 25, correct: 10, abstain: 40 });
    expect(heldOut.correct + heldOut.abstain).toBe(heldOut.allowN + heldOut.redirectN);
  });

  it("puts held-out rows exactly at their thresholds inside the band on both legs", () => {
    expect(fitJudge(BOUNDARY).heldOut).toEqual({ allowN: 25, redirectN: 25, correct: 50, abstain: 0 });
  });
});

describe("fitJudge — chronological split", () => {
  it("yields the identical fit from a shuffled input — the ts sort is total", () => {
    expect(fitJudge([...MAIN].reverse())).toEqual(fitJudge(MAIN));
    expect(fitJudge(STRIDED)).toEqual(fitJudge(MAIN));
  });

  it("fits on strictly the earlier 80% by ts — held-out rows cannot move the quantiles", () => {
    const fitted = fitJudge(SPLIT);
    expect(fitted.llmAllow).toBe(0.2);
    expect(fitted.llmBlock).toBe(0.8);
  });

  it("splits at Math.ceil(n · 0.8): 300 fit rows and 75 held out of 375", () => {
    const fitted = fitJudge(MAIN);
    expect(fitted.fitAllowN + fitted.fitRedirectN).toBe(300);
    expect(fitted.heldOut.allowN + fitted.heldOut.redirectN).toBe(75);
  });
});

describe("fitJudge — the floor", () => {
  it("throws naming the allow class when the fit window holds only 99 allow rows", () => {
    expect(() => fitJudge(SHORT_ALLOW)).toThrow(/allow/);
  });

  it("throws naming the redirect class when the fit window holds only 99 redirect rows", () => {
    expect(() => fitJudge(SHORT_REDIRECT)).toThrow(/redirect/);
  });

  it("fits rather than refuses at exactly the floor (100 rows per class)", () => {
    expect(fitJudge(SPLIT).fitAllowN).toBe(MIN_ROWS_PER_CLASS);
    expect(fitJudge(SPLIT).fitRedirectN).toBe(MIN_ROWS_PER_CLASS);
  });
});

// A 100-row sweep i/100 (0 → 0.99): the 1st percentile sits at rank 0.01·99 = 0.99 → 0.0099, the
// median at rank 49.5 → 0.495, the 99th at rank 98.01 → 0.9801, and floor(i/5) drops exactly 5
// rows into each of the 20 bins.
const SWEEP = Array.from({ length: 100 }, (_, i) => i / 100);

describe("judgeDistribution", () => {
  it("reports n/min/max and the interpolated percentiles of a known array", () => {
    const distribution = judgeDistribution(SWEEP);
    expect(distribution.n).toBe(100);
    expect(distribution.min).toBe(0);
    expect(distribution.max).toBe(0.99);
    expect(distribution.p01).toBeCloseTo(0.0099, 10);
    expect(distribution.p50).toBeCloseTo(0.495, 10);
    expect(distribution.p99).toBeCloseTo(0.9801, 10);
    const sorted = [...SWEEP].sort(ascending);
    expect(distribution.p01).toBe(percentile(sorted, 0.01));
    expect(distribution.p50).toBe(percentile(sorted, 0.5));
    expect(distribution.p99).toBe(percentile(sorted, 0.99));
  });

  it("buckets into 20 fixed bins over [0,1] that sum to n", () => {
    const distribution = judgeDistribution(SWEEP);
    expect(distribution.histogram).toHaveLength(20);
    expect(distribution.histogram.reduce((sum, count) => sum + count, 0)).toBe(distribution.n);
    expect(distribution.histogram).toEqual(Array.from({ length: 20 }, () => 5));
  });

  it("clamps values outside [0,1] before binning and before min/max", () => {
    const distribution = judgeDistribution([-0.5, 1.5, 0.5]);
    expect(distribution.n).toBe(3);
    expect(distribution.min).toBe(0);
    expect(distribution.max).toBe(1);
    // Rank 0.02 of three clamped rows interpolates off the 0 boundary; rank 1.98 off the 1.
    expect(distribution.p01).toBeCloseTo(0.01, 10);
    expect(distribution.p99).toBeCloseTo(0.99, 10);
    expect(distribution.histogram[0]).toBe(1);
    expect(distribution.histogram[10]).toBe(1);
    expect(distribution.histogram[19]).toBe(1);
    expect(distribution.histogram.reduce((sum, count) => sum + count, 0)).toBe(3);
  });

  it("throws on an empty input — percentile throws, and the report is never silently blank", () => {
    expect(() => judgeDistribution([])).toThrow(/empty/);
  });

  it("leaves the caller's array untouched — clamping and sorting work on copies", () => {
    const input = [0.9, 0.1, 1.5];
    judgeDistribution(input);
    expect(input).toEqual([0.9, 0.1, 1.5]);
  });

  it("throws on a NaN input — a NaN has no band and must not reach the report as a number", () => {
    expect(() => judgeDistribution([0.5, Number.NaN])).toThrow(/NaN/);
    expect(() => judgeDistribution([Number.NaN])).toThrow(/NaN/);
  });
});

import { describe, it, expect } from "vitest";
import { Label } from "../src/types";
import { MARGIN_GRID, fitTau } from "../src/calibrate";

type Row = { id: string; label: Label; simIn: number; simOut: number };

/** Fixture shorthand — arg order mirrors the score shape: id, label, simIn, simOut. */
const row = (id: string, label: Label, simIn: number, simOut: number): Row => ({ id, label, simIn, simOut });

// 200-row uniform fixture: in-rows sweep simIn over [0.8, 1.0], out-rows sweep simOut over
// [0.7, 0.95]; the cross similarity is parked at 0.5 so it never interferes with the quantiles.
// 2nd percentile of 100 points sits at rank 0.02·99 = 1.98 → 0.8 + 1.98·(0.2/99) = 0.804 and
// 0.7 + 1.98·(0.25/99) = 0.705.
const UNIFORM: Row[] = [
  ...Array.from({ length: 100 }, (_, i) => row(`in-${i}`, "in", 0.8 + (i * 0.2) / 99, 0.5)),
  ...Array.from({ length: 100 }, (_, i) => row(`out-${i}`, "out", 0.5, 0.7 + (i * 0.25) / 99)),
];

// Every row clears the τ gate exactly: each class's gated similarity is constant 0.9, so the
// 2nd percentile is 0.9 itself. The winning side's gap is 0.11–0.12 — above 0.1 but below
// 0.15 — so only margins 0.05 and 0.1 reach a perfect balanced accuracy and the tie rule
// must hand the pick to the larger of the two.
const SEPARATED_AT_01: Row[] = [
  row("in-a", "in", 0.9, 0.79),
  row("in-b", "in", 0.9, 0.78),
  row("out-a", "out", 0.79, 0.9),
  row("out-b", "out", 0.78, 0.9),
];

// Gaps of 0.16–0.17: margins 0.05, 0.1 and 0.15 all score 1.0 and only 0.2 drops → the tie
// must resolve to 0.15, not to the first margin that reached the maximum.
const SEPARATED_AT_015: Row[] = [
  row("in-a", "in", 0.9, 0.74),
  row("in-b", "in", 0.9, 0.73),
  row("out-a", "out", 0.74, 0.9),
  row("out-b", "out", 0.73, 0.9),
];

// Gap of 0.07: clears 0.05 only, so the argmax must pick the SMALLEST margin — guarding
// against a tie rule that leans largest-margin regardless of score.
const SEPARATED_AT_005: Row[] = [row("in-a", "in", 0.9, 0.83), row("out-a", "out", 0.83, 0.9)];

// Degenerate splits: a class with zero rows has no quantile to fit — loud, never silent.
const ONLY_IN: Row[] = [row("in-a", "in", 0.9, 0.5), row("in-b", "in", 0.95, 0.4)];
const ONLY_OUT: Row[] = [row("out-a", "out", 0.5, 0.9), row("out-b", "out", 0.4, 0.95)];

describe("MARGIN_GRID", () => {
  it("is the documented sweep [0.05, 0.1, 0.15, 0.2]", () => {
    expect([...MARGIN_GRID]).toEqual([0.05, 0.1, 0.15, 0.2]);
  });
});

describe("fitTau — quantile fit", () => {
  it("fits tauPass ≈ 0.804: 2nd percentile of the in-rows' simIn, linearly interpolated", () => {
    expect(fitTau(UNIFORM).tauPass).toBeCloseTo(0.804, 10);
  });

  it("fits tauBlock ≈ 0.705: 2nd percentile of the out-rows' simOut", () => {
    expect(fitTau(UNIFORM).tauBlock).toBeCloseTo(0.705, 10);
  });

  it("re-derives both τ on every call — no caching, no module state", () => {
    const first = fitTau(SEPARATED_AT_01);
    const shiftedIn = SEPARATED_AT_01.map((r) => (r.label === "in" ? { ...r, simIn: 0.95 } : r));
    const second = fitTau(shiftedIn);
    expect(second.tauPass).toBe(0.95);
    expect(second.tauBlock).toBe(first.tauBlock);
    expect(second.tauPass).not.toBe(first.tauPass);
  });

  it("takes exactly one argument — the calibration array itself (in-sample discipline)", () => {
    // Held-out rows cannot reach the fit by construction: there is no second parameter to
    // pass them through, and the fit reads nothing but the array it is handed.
    expect(fitTau.length).toBe(1);
  });
});

describe("fitTau — margin sweep", () => {
  it("picks margin 0.1 with balancedAccuracy 1.0 where the tie is 0.05 vs 0.1", () => {
    expect(fitTau(SEPARATED_AT_01)).toEqual({ tauPass: 0.9, tauBlock: 0.9, margin: 0.1, balancedAccuracy: 1.0 });
  });

  it("resolves a three-way tie (0.05/0.1/0.15 all perfect) to the largest margin", () => {
    const fitted = fitTau(SEPARATED_AT_015);
    expect(fitted.margin).toBe(0.15);
    expect(fitted.balancedAccuracy).toBe(1.0);
  });

  it("picks the smallest margin when only it separates the classes", () => {
    const fitted = fitTau(SEPARATED_AT_005);
    expect(fitted.margin).toBe(0.05);
    expect(fitted.balancedAccuracy).toBe(1.0);
  });
});

describe("fitTau — degenerate splits", () => {
  it("throws when the split has no in-rows (nothing to fit tauPass from)", () => {
    expect(() => fitTau(ONLY_OUT)).toThrow(/in/);
  });

  it("throws when the split has no out-rows (nothing to fit tauBlock from)", () => {
    expect(() => fitTau(ONLY_IN)).toThrow(/out/);
  });

  it("throws on an empty split", () => {
    expect(() => fitTau([])).toThrow(/empty|in/);
  });
});

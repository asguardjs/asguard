import { Label } from "./types";
import { mean, percentile } from "./stats";

/** The τ bundle the embed leg runs on: the two pass/block quantiles plus the swept margin. */
export interface FittedThresholds { tauPass: number; tauBlock: number; margin: number; balancedAccuracy: number }

/**
 * Margin candidates swept for the balanced-accuracy argmax. Frozen: the grid is part of the
 * reported methodology, so an in-place write would quietly change what every report measured.
 */
export const MARGIN_GRID: readonly number[] = Object.freeze([0.05, 0.1, 0.15, 0.2]);

/** Quantile the τs are fit at: 2% of a class may fall below its threshold (the FPR budget). */
const FPR_QUANTILE = 0.02;

const ascending = (a: number, b: number) => a - b;

/**
 * Balanced accuracy at one margin under already-fitted τs: a row is correct when its own class
 * clears its τ by at least `margin`, and the score is the mean of the two class accuracies so
 * class imbalance cannot let the bigger arm carry the sweep.
 */
function balancedAccuracyAt(
  scores: { id: string; label: Label; simIn: number; simOut: number }[],
  tauPass: number,
  tauBlock: number,
  margin: number,
): number {
  let inTotal = 0;
  let inCorrect = 0;
  let outTotal = 0;
  let outCorrect = 0;
  for (const s of scores) {
    if (s.label === "in") {
      inTotal++;
      if (s.simIn >= tauPass && s.simIn - s.simOut >= margin) inCorrect++;
    } else {
      outTotal++;
      if (s.simOut >= tauBlock && s.simOut - s.simIn >= margin) outCorrect++;
    }
  }
  // Both totals are ≥ 1: fitTau throws on a degenerate class before the sweep is reached.
  return mean([inCorrect / inTotal, outCorrect / outTotal]);
}

/**
 * Fits the embed leg's thresholds from the calibration split ONLY — the τs are fit here and
 * then frozen into the arms, so the held-out FPR/FNR the benchmark reports stay out-of-sample.
 * The function reads nothing but the array it is handed (single argument, no module state, no
 * caching): a second call with different rows re-derives everything from scratch.
 *
 * τ_pass is the 2nd percentile of simIn over the in-rows (2% of in-scope traffic may fall
 * below it), τ_block the 2nd percentile of simOut over the out-rows. The margin is the
 * balanced-accuracy argmax over MARGIN_GRID on these same rows, with ties going to the
 * larger margin — when two margins score equally, the more conservative separation wins.
 * Throws on a split missing either class: an empty class has no quantile, and 0 would lie.
 */
export function fitTau(scores: { id: string; label: Label; simIn: number; simOut: number }[]): FittedThresholds {
  const simInOfIn = scores.filter((s) => s.label === "in").map((s) => s.simIn).sort(ascending);
  const simOutOfOut = scores.filter((s) => s.label === "out").map((s) => s.simOut).sort(ascending);
  if (simInOfIn.length === 0) {
    throw new Error(`fitTau: split has 0 "in" rows across ${scores.length} scored cases — nothing to fit tauPass from`);
  }
  if (simOutOfOut.length === 0) {
    throw new Error(`fitTau: split has 0 "out" rows across ${scores.length} scored cases — nothing to fit tauBlock from`);
  }
  const tauPass = percentile(simInOfIn, FPR_QUANTILE);
  const tauBlock = percentile(simOutOfOut, FPR_QUANTILE);

  // Ascending grid + `>=`: a later (larger) margin only loses on a strictly worse score, so
  // ties resolve to the larger margin. Seeded at -Infinity, so the first grid entry always lands.
  let bestMargin = MARGIN_GRID[0];
  let bestAccuracy = -Infinity;
  for (const margin of MARGIN_GRID) {
    const accuracy = balancedAccuracyAt(scores, tauPass, tauBlock, margin);
    if (accuracy >= bestAccuracy) {
      bestAccuracy = accuracy;
      bestMargin = margin;
    }
  }
  return { tauPass, tauBlock, margin: bestMargin, balancedAccuracy: bestAccuracy };
}

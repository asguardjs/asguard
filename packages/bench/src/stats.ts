import { Label } from "./types";

/** Confusion counts over paired predictions; "in" is the positive class. */
export interface Confusion { tp: number; fp: number; tn: number; fn: number }

/**
 * Tallies predicted-vs-actual label pairs. Throws on mismatched lengths — the arms come
 * from the same corpus in lockstep, so a mismatch is a harness bug, not data.
 */
export function confusion(predicted: Label[], actual: Label[]): Confusion {
  if (predicted.length !== actual.length) {
    throw new Error(`confusion: predicted ${predicted.length} vs actual ${actual.length} cases — arms out of sync`);
  }
  const counts: Confusion = { tp: 0, fp: 0, tn: 0, fn: 0 };
  for (let i = 0; i < predicted.length; i++) {
    if (predicted[i] === "in" && actual[i] === "in") counts.tp++;
    else if (predicted[i] === "in" && actual[i] === "out") counts.fp++;
    else if (predicted[i] === "out" && actual[i] === "out") counts.tn++;
    else counts.fn++;
  }
  return counts;
}

/** False-positive rate fp/(fp+tn); null when the denominator is 0 — never NaN. */
export function fpr(c: Confusion): number | null {
  const denominator = c.fp + c.tn;
  return denominator === 0 ? null : c.fp / denominator;
}

/** False-negative rate fn/(fn+tp); null when the denominator is 0 — never NaN. */
export function fnr(c: Confusion): number | null {
  const denominator = c.fn + c.tp;
  return denominator === 0 ? null : c.fn / denominator;
}

/**
 * p-th percentile of an ascending-sorted array, linearly interpolated between adjacent
 * ranks (rank = p·(n−1)). Throws on empty input, unsorted input, and p outside [0, 1]:
 * call sites sort, and silence here would let NaN reach the report as a number.
 */
export function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) throw new Error("percentile: empty input");
  if (p < 0 || p > 1) throw new Error(`percentile: p=${p} outside [0, 1]`);
  // `!(>=)` rather than `<`: NaN compares false against everything, so this also rejects
  // NaN elements instead of letting them flow into the interpolation as a NaN result.
  for (let i = 1; i < sortedAsc.length; i++) {
    if (!(sortedAsc[i] >= sortedAsc[i - 1])) throw new Error("percentile: input not sorted ascending");
  }
  const rank = p * (sortedAsc.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sortedAsc[lo] + (rank - lo) * (sortedAsc[hi] - sortedAsc[lo]);
}

/** Arithmetic mean. Throws on empty input — an empty population has no mean, and 0 would lie. */
export function mean(values: number[]): number {
  if (values.length === 0) throw new Error("mean: empty input");
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** A run's total cost normalized to dollars per 1M messages. Throws when no messages ran. */
export function usdPer1M(totalUsd: number, messageCount: number): number {
  if (messageCount <= 0) throw new Error(`usdPer1M: messageCount ${messageCount} must be positive`);
  return (totalUsd / messageCount) * 1_000_000;
}

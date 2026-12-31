import { percentile } from "./stats";

/**
 * One ledger-derived judge example: the banding probability the judge leg produced, the class it
 * actually belongs to (the effective action, shadow rewrites unwrapped), and when it happened.
 * `ts` orders the chronological split; `p` is the quantity both bands are fit from.
 */
export interface JudgePairSample { ts: number; label: "allow" | "redirect"; p: number }

/** The judge leg's fitted bands plus the out-of-sample evidence they were scored against. */
export interface FittedJudgeThresholds {
  llmAllow: number;
  llmBlock: number;
  fitAllowN: number;
  fitRedirectN: number;
  heldOut: { allowN: number; redirectN: number; correct: number; abstain: number };
}

/**
 * The per-class floor the fit refuses below. Frozen: lowering it would quietly let a thin ledger
 * produce confident-looking bands, and every published number names the floor it was fit against.
 */
export const MIN_ROWS_PER_CLASS = 100;

/** Quantiles the bands are fit at: 2% of a class may fall outside its band (the FPR budget). */
const ALLOW_QUANTILE = 0.02;
const BLOCK_QUANTILE = 0.98;

/** Share of the chronological window the fit consumes; the rest is held out and scored. */
const FIT_SHARE = 0.8;

const ascending = (a: number, b: number) => a - b;

/**
 * Fits the judge leg's bands the way `fitTau` fits the embed leg's τ: the samples handed in (the
 * caller's ledger query, not this file's — there is no DB access here) are ordered by `ts` and
 * split chronologically, the bands are fit on the earlier window ONLY, and the later window is
 * scored against them so the numbers that reach the report stay out-of-sample — traffic drifts,
 * so a random split would flatter them. The function reads nothing but the array it is handed
 * (single argument, no module state, no caching): a second call with different rows re-derives
 * everything from scratch.
 *
 * `llmAllow` is the 2nd percentile of `p` over the fit window's allow rows (2% of allowed
 * traffic may fall below it); `llmBlock` the 98th percentile over its redirect rows (2% of
 * redirected traffic may exceed it). Between them sits the abstain band. Throws when either
 * fit-window class is under MIN_ROWS_PER_CLASS, naming the deficient class: a thin class has no
 * trustworthy quantile, and 0 would lie.
 */
export function fitJudge(samples: JudgePairSample[]): FittedJudgeThresholds {
  // Distinct `ts` values order the rows totally, so the same set splits the same way whatever
  // order it arrives in. Equal `ts` keep the caller's order (`sort` is stable, ES2019+) — which
  // is canonical because the real caller, `judgePairRows`, delivers `ts DESC, id DESC`, an order
  // this ascending re-sort preserves verbatim inside a tie group.
  const ordered = [...samples].sort((a, b) => a.ts - b.ts);
  const splitAt = Math.ceil(ordered.length * FIT_SHARE);
  const fit = ordered.slice(0, splitAt);
  const heldOut = ordered.slice(splitAt);

  const allowPs = fit.filter((s) => s.label === "allow").map((s) => s.p).sort(ascending);
  const redirectPs = fit.filter((s) => s.label === "redirect").map((s) => s.p).sort(ascending);
  if (allowPs.length < MIN_ROWS_PER_CLASS) {
    throw new Error(
      `fitJudge: fit window has ${allowPs.length} "allow" rows across ${fit.length} fit samples — below the ${MIN_ROWS_PER_CLASS}-row floor, nothing to fit llmAllow from`,
    );
  }
  if (redirectPs.length < MIN_ROWS_PER_CLASS) {
    throw new Error(
      `fitJudge: fit window has ${redirectPs.length} "redirect" rows across ${fit.length} fit samples — below the ${MIN_ROWS_PER_CLASS}-row floor, nothing to fit llmBlock from`,
    );
  }
  const llmAllow = percentile(allowPs, ALLOW_QUANTILE);
  const llmBlock = percentile(redirectPs, BLOCK_QUANTILE);

  // The leg's own banding rule, scored out-of-sample: a row is correct when its own class clears
  // its band (p >= llmAllow on an allow row, p <= llmBlock on a redirect row), and a row landing
  // in the middle band is an abstain — the judge declining rather than guessing — so it is
  // counted apart instead of being folded into the errors.
  let allowN = 0;
  let redirectN = 0;
  let correct = 0;
  let abstain = 0;
  for (const s of heldOut) {
    if (s.label === "allow") {
      allowN++;
      if (s.p >= llmAllow) correct++;
      else abstain++;
    } else {
      redirectN++;
      if (s.p <= llmBlock) correct++;
      else abstain++;
    }
  }
  return {
    llmAllow,
    llmBlock,
    fitAllowN: allowPs.length,
    fitRedirectN: redirectPs.length,
    heldOut: { allowN, redirectN, correct, abstain },
  };
}

/** A probability population summarized the way the report reads it: edges, percentiles, 20-bin shape. */
export interface JudgeDistribution { n: number; min: number; max: number; p01: number; p50: number; p99: number; histogram: number[] }

/** Fixed bins over [0,1]. Part of the reported methodology — a per-call width would break comparability. */
const HISTOGRAM_BINS = 20;

/**
 * Shape of a population of judge probabilities. Inputs are clamped into [0,1] first — the ledger
 * may hand back a value a rounding step outside the unit interval, and dropping it would hide a
 * sample — then summarized with the same `percentile` the fits use, so a report's p01/p50/p99 and
 * a fit's bands are read off the same interpolation. `histogram` is HISTOGRAM_BINS fixed bins
 * covering [0,1], summing to `n`.
 */
export function judgeDistribution(ps: number[]): JudgeDistribution {
  // NaN is rejected up front: the clamp cannot fold it anywhere, and percentile only catches it
  // when it collides with a neighbour — a lone NaN would otherwise reach the report as a number.
  for (const p of ps) {
    if (Number.isNaN(p)) throw new Error(`judgeDistribution: NaN among ${ps.length} inputs — a NaN probability has no band`);
  }
  const clamped = ps.map((p) => Math.min(1, Math.max(0, p)));
  const sorted = [...clamped].sort(ascending);
  // Percentiles come first, so an empty population dies in `percentile` (it throws on no
  // inputs) before the min/max reads below could run against an empty array.
  const p01 = percentile(sorted, 0.01);
  const p50 = percentile(sorted, 0.5);
  const p99 = percentile(sorted, 0.99);
  const histogram = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const p of clamped) {
    // `min` keeps 1.0 inside the last bin instead of walking off the end of the array.
    histogram[Math.min(HISTOGRAM_BINS - 1, Math.floor(p * HISTOGRAM_BINS))]++;
  }
  return { n: clamped.length, min: sorted[0], max: sorted[sorted.length - 1], p01, p50, p99, histogram };
}

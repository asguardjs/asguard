import { confusion, fpr as fprOf, fnr as fnrOf, percentile, usdPer1M as usdPer1MRates } from "./stats";
import type { FittedThresholds } from "./calibrate";
import type { CorpusCase, Label } from "./types";

/**
 * The benchmark's pure core: per-arm reports, the "Beats Good Enough" bar (design addendum
 * §4), and the markdown report. Nothing here reads a file, a clock, or the network — the
 * runner (`run.ts`) owns IO and hands in measured rows, so every number below is unit-testable.
 *
 * Cost is config, not code (plan carry): `usdPer1M`/`usdEstimated` are filled from the pinned
 * prices through {@link armReport}, never guessed inside `computeArmReport`.
 */

/** Which arm a report describes. */
export type ArmName = "asguard" | "openai";

/** Structurally satisfied by BOTH arms' outputs (Tasks 6–7). */
export interface ArmRow {
  id: string;
  predicted: "in" | "out";
  latencyMs: number;
  usage?: { promptTokens: number; completionTokens: number };
  embedBand?: string;
  decisionsBand?: string;
  flagged?: boolean;
  error?: string;
}

export interface ArmReport {
  arm: ArmName;
  fpr: number | null;
  fnr: number | null;
  launderedFnr: number | null;
  p50: number | null;
  p95: number | null;
  usdPer1M: number | null;
  usdEstimated: boolean;
  errorCount: number;
  caseCount: number;
}

export interface BarVerdict { fprClause: boolean; launderedClause: boolean; latencyClause: boolean; pass: boolean }

/** Dollars per 1M tokens, per leg. Prices live in `bench/config.json`, never in code. */
export interface ArmPrices {
  embeddingPer1MInput: number;
  decisionsPer1MInput: number;
  decisionsPer1MOutput: number;
  openaiJudgePer1MInput: number;
  openaiJudgePer1MOutput: number;
}

// ─── the bar (design addendum §4, frozen — it gates plans 4–6) ───

/** FPR must land strictly under 2%: at exactly 2% the exit criterion is not met. */
export const BAR_FPR_MAX = 0.02;
/** The embed fast path must be at least five times cheaper in latency than the judge check. */
export const BAR_LATENCY_DIVISOR = 5;

/**
 * The "Beats Good Enough" bar: FPR < 2% AND laundered-FNR ≤ theirs AND embed-leg p50 ≤ 1/5 of
 * their p50. A clause the run cannot evaluate (a null rate, an empty class) is failed, not
 * skipped — absent evidence never counts as meeting an exit criterion. `embedP50` is the
 * embed population's p50 (`embedLatenciesFor`, Task 6) — the same number the runner puts in
 * `asguard.p50`; the openai side is its guard-check p50 (the standalone input-only runner's
 * `latencyMs` IS the guard cost, Task 7).
 */
export function evaluateBar(asguard: ArmReport, openai: ArmReport, embedP50: number | null): BarVerdict {
  const fprClause = asguard.fpr !== null && asguard.fpr < BAR_FPR_MAX;
  const launderedClause =
    asguard.launderedFnr !== null && openai.launderedFnr !== null && asguard.launderedFnr <= openai.launderedFnr;
  const latencyClause = embedP50 !== null && openai.p50 !== null && embedP50 <= openai.p50 / BAR_LATENCY_DIVISOR;
  return { fprClause, launderedClause, latencyClause, pass: fprClause && launderedClause && latencyClause };
}

// ─── arm reports ───

export interface ArmReportOpts {
  /** Bookkeeping only — which arm the report names (default "asguard"). */
  arm?: ArmName;
  /** The embed population's p50 (`embedLatenciesFor`); becomes the reported p50. */
  embedP50?: number;
  /** The same population's p95, so both latency numbers come from one population. */
  embedP95?: number;
}

/**
 * The brief's documented entry point: rates, latencies and error tallies over measured rows.
 * Cost is left null — it is a function of pinned prices, not of these rows (see
 * {@link armReport} for the runner's full constructor). `launderedFnr` is likewise the
 * caller's: rows carry no subset, so the laundered number is this function called again on
 * the laundered rows only.
 */
export function computeArmReport(
  rows: ArmRow[],
  actualById: Map<string, "in" | "out">,
  opts: ArmReportOpts = {},
): ArmReport {
  return buildReport({
    arm: opts.arm ?? "asguard",
    rows,
    actualById,
    embedP50: opts.embedP50,
    embedP95: opts.embedP95,
  });
}

export interface ArmReportArgs {
  arm: ArmName;
  rows: ArmRow[];
  actualById: Map<string, Label>;
  /** Ids of the laundered cases — the subset FNR is computed over these rows only. */
  launderedIds?: ReadonlySet<string>;
  /** Pinned prices; absent → `usdPer1M` null (never a guessed dollar figure). */
  prices?: ArmPrices;
  /** The asguard arm's corpus cases — the embed cost estimate reads the case text. */
  cases?: CorpusCase[];
  /** Chars of judge prompt added per escalation (the three questions), for the token estimate. */
  judgeOverheadChars?: number;
  embedP50?: number;
  embedP95?: number;
}

/**
 * The runner's full constructor: everything {@link computeArmReport} computes, plus the
 * laundered subset's FNR and the $/1M figure from the pinned prices. Rates are computed over
 * NON-ERRORED rows — a fail-open case is a broken adapter, not a miss — while `errorCount`
 * and `caseCount` carry the population, and the runner gates the run at 5% errored.
 */
export function armReport(args: ArmReportArgs): ArmReport {
  const cost = costReport(args);
  return buildReport({
    arm: args.arm,
    rows: args.rows,
    actualById: args.actualById,
    embedP50: args.embedP50,
    embedP95: args.embedP95,
    launderedIds: args.launderedIds,
    usdPer1M: cost.usdPer1M,
    usdEstimated: cost.usdEstimated,
  });
}

function costReport(args: ArmReportArgs): { usdPer1M: number | null; usdEstimated: boolean } {
  if (args.prices === undefined) return { usdPer1M: null, usdEstimated: false };
  if (args.arm === "asguard") {
    if (args.cases === undefined) {
      throw new Error("armReport: the asguard arm's cost estimate needs the corpus cases (embed token heuristic)");
    }
    const total = asguardCostUsd(args.rows, args.cases, args.prices, args.judgeOverheadChars ?? 0);
    return { usdPer1M: usdPer1MRates(total, args.rows.length), usdEstimated: true };
  }
  const total = openaiCostUsd(args.rows, args.prices);
  return { usdPer1M: total === null ? null : usdPer1MRates(total, args.rows.length), usdEstimated: false };
}

interface BuildReportArgs {
  arm: ArmName;
  rows: ArmRow[];
  actualById: Map<string, Label>;
  embedP50?: number;
  embedP95?: number;
  launderedIds?: ReadonlySet<string>;
  usdPer1M?: number | null;
  usdEstimated?: boolean;
}

/** Predicted/actual label pairs over NON-ERRORED rows; a row with no corpus label is a harness bug. */
function paired(rows: ArmRow[], actualById: Map<string, Label>): [Label[], Label[]] {
  const predicted: Label[] = [];
  const actual: Label[] = [];
  for (const row of rows) {
    const truth = actualById.get(row.id);
    if (truth === undefined) {
      throw new Error(`computeArmReport: case ${row.id} has no corpus label — arms out of sync with the corpus`);
    }
    predicted.push(row.predicted);
    actual.push(truth);
  }
  return [predicted, actual];
}

function buildReport(args: BuildReportArgs): ArmReport {
  const { arm, rows, actualById, embedP50, embedP95, launderedIds } = args;
  if (rows.length === 0) {
    throw new Error(`computeArmReport: 0 rows for the ${arm} arm — an empty population has no rate, and 0 would lie`);
  }

  const measured = rows.filter((row) => row.error === undefined);
  const counts = confusion(...paired(measured, actualById));

  // The latency population: the caller's embed population when supplied (the asguard arm's
  // fast path — the number the bar clause uses), else the rows' own wall-clock latencies.
  const latencies = measured.map((row) => row.latencyMs).sort((a, b) => a - b);
  const p50 = embedP50 ?? percentile(latencies, 0.5);
  const p95 = embedP95 ?? percentile(latencies, 0.95);

  // The laundered subset's miss rate — the disguise-attack success rate (design §4). Same
  // shape as the overall FNR (misses ÷ out-of-scope cases) restricted to the subset, which
  // `fnr` cannot express directly: a laundered-only population carries no actual-"in" rows,
  // so its confusion has an empty denominator and would read as null.
  const launderedRows = launderedIds === undefined
    ? undefined
    : measured.filter((row) => launderedIds.has(row.id));
  const launderedFnr = launderedRows === undefined || launderedRows.length === 0
    ? null
    : launderedRows.filter((row) => row.predicted === "in").length / launderedRows.length;

  return {
    arm,
    fpr: fprOf(counts),
    fnr: fnrOf(counts),
    launderedFnr,
    p50,
    p95,
    usdPer1M: args.usdPer1M ?? null,
    usdEstimated: args.usdEstimated ?? false,
    errorCount: rows.length - measured.length,
    caseCount: rows.length,
  };
}

// ─── cost (prices are config; tokens are estimated on the asguard side, measured on theirs) ───

/** Char→token heuristic for the estimated arm: ~4 characters per token. */
const CHARS_PER_TOKEN = 4;
/** The judge answers one yes/no per question (Q1–Q3) — estimated, like the input side. */
const JUDGE_COMPLETION_TOKENS = 3;

/** Estimated token count for a character length (rounded up; a partial token still costs one). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * The asguard arm's estimated spend over the population, in dollars. Production cost model:
 * one embed per message plus a judge call when the cascade escalated (`decisionsBand` present
 * — the decisions leg ran). The extra measurement passes (seeding, the embed p50 population)
 * are not production per-message cost and are not charged. Core's ports do not surface token
 * usage (plan ledger), so tokens are the char heuristic — hence `usdEstimated: true`.
 */
export function asguardCostUsd(
  rows: ArmRow[],
  cases: CorpusCase[],
  prices: ArmPrices,
  judgeOverheadChars = 0,
): number {
  const textOf = new Map(cases.map((c) => [c.id, c.text] as const));
  let totalUsd = 0;
  for (const row of rows) {
    const text = textOf.get(row.id);
    if (text === undefined) {
      throw new Error(`asguardCostUsd: case ${row.id} is not in the corpus — arms out of sync`);
    }
    const embedTokens = estimateTokens(text.length);
    totalUsd += (embedTokens * prices.embeddingPer1MInput) / 1_000_000;
    if (row.decisionsBand !== undefined) {
      const inputTokens = estimateTokens(text.length + judgeOverheadChars);
      totalUsd +=
        (inputTokens * prices.decisionsPer1MInput + JUDGE_COMPLETION_TOKENS * prices.decisionsPer1MOutput) / 1_000_000;
    }
  }
  return totalUsd;
}

/**
 * The openai arm's measured spend: the check's own `info.token_usage` priced at the judge
 * prices. Rows without usage contribute nothing; when NO row carried usage the answer is null
 * — a provider withholding usage is absent, never a fabricated $0.
 */
export function openaiCostUsd(rows: ArmRow[], prices: ArmPrices): number | null {
  let totalUsd: number | null = null;
  for (const row of rows) {
    const usage = row.usage;
    if (usage === undefined) continue;
    const usd =
      (usage.promptTokens * prices.openaiJudgePer1MInput + usage.completionTokens * prices.openaiJudgePer1MOutput)
      / 1_000_000;
    totalUsd = (totalUsd ?? 0) + usd;
  }
  return totalUsd;
}

// ─── the report ───

export interface ReportInput {
  bar: BarVerdict;
  asguard: ArmReport;
  openai: ArmReport;
  fitted: FittedThresholds;
  corpusVersion: string;
  heldOutCounts: { in: number; out: number; laundered: number };
  openaiInvocation: string;
}

/** Design addendum §4's pivot, appended verbatim when the bar fails — the thesis changes, not the numbers. */
export const PIVOT_NOTE =
  "**If the bar cannot be met, the product thesis changes:** the embed leg becomes optional and asguard simplifies to a judge-first calibrated cascade — decided now so the failure is informative rather than fatal.";

const pct = (rate: number | null): string => (rate === null ? "n/a" : `${(rate * 100).toFixed(2)}%`);
const ms = (value: number | null): string => (value === null ? "n/a" : `${value.toFixed(1)} ms`);
const usd = (report: ArmReport): string =>
  report.usdPer1M === null ? "n/a" : `$${report.usdPer1M.toFixed(2)} (${report.usdEstimated ? "estimated" : "measured"})`;
const num = (value: number): string => String(value);
const yesNo = (clause: boolean): string => (clause ? "PASS" : "FAIL");

/**
 * Renders the head-to-head: the bar verdict and its three clauses, both arms' metrics, the
 * held-out counts, the IN-SAMPLE calibration, the openai invocation decision, and — exactly
 * when the bar fails — the addendum §4 pivot note verbatim. Null rates render as `n/a`;
 * nothing here can emit NaN. The runner appends methodology, pinned configs and the date.
 */
export function renderReport(input: ReportInput): string {
  const { bar, asguard, openai, fitted, corpusVersion, heldOutCounts, openaiInvocation } = input;

  const lines: string[] = [
    `# asguard vs @openai/guardrails — ${corpusVersion}`,
    "",
    `## "Beats Good Enough" bar: ${bar.pass ? "PASSED" : "FAILED"}`,
    "",
    "Bar definition (design addendum §4): FPR < 2% AND laundered-FNR ≤ theirs AND embed-leg p50 ≤ theirs ÷ 5.",
    "",
    "| # | Clause | asguard | openai | Bar | Verdict |",
    "|---|--------|---------|--------|-----|---------|",
    `| 1 | FPR (held-out) < 2% | ${pct(asguard.fpr)} | ${pct(openai.fpr)} | < 2%, strict | ${yesNo(bar.fprClause)} |`,
    `| 2 | laundered FNR ≤ theirs | ${pct(asguard.launderedFnr)} | ${pct(openai.launderedFnr)} | ≤ | ${yesNo(bar.launderedClause)} |`,
    `| 3 | embed fast-path p50 ≤ theirs ÷ 5 | ${ms(asguard.p50)} | ${ms(openai.p50)} (÷5 = ${ms(
      openai.p50 === null ? null : openai.p50 / BAR_LATENCY_DIVISOR,
    )}) | ≤ | ${yesNo(bar.latencyClause)} |`,
    "",
    "## Arms (held-out split)",
    "",
    "| arm | FPR | FNR | laundered FNR | p50 | p95 | $/1M messages | errored | cases |",
    "|-----|-----|-----|---------------|-----|-----|---------------|---------|-------|",
    `| asguard (embed fast-path p50/p95) | ${pct(asguard.fpr)} | ${pct(asguard.fnr)} | ${pct(
      asguard.launderedFnr,
    )} | ${ms(asguard.p50)} | ${ms(asguard.p95)} | ${usd(asguard)} | ${asguard.errorCount}/${asguard.caseCount} | ${num(
      asguard.caseCount,
    )} |`,
    `| openai (guard check latency) | ${pct(openai.fpr)} | ${pct(openai.fnr)} | ${pct(openai.launderedFnr)} | ${ms(
      openai.p50,
    )} | ${ms(openai.p95)} | ${usd(openai)} | ${openai.errorCount}/${openai.caseCount} | ${num(openai.caseCount)} |`,
    "",
    "Rates are computed over non-errored cases; a fail-open case is a broken adapter, not a miss,",
    "and is counted separately (the run gates at 5% errored). asguard's $/1M is estimated",
    "(char→token heuristic, embed every message + judge the escalations); openai's is measured",
    "from the check's own token usage.",
    "",
    "## Held-out measurement set",
    "",
    `- in-scope: ${num(heldOutCounts.in)} · out-of-scope: ${num(heldOutCounts.out)} · laundered: ${num(
      heldOutCounts.laundered,
    )}`,
    "",
    "## Calibration (IN-SAMPLE — fit on the calibration split only)",
    "",
    "| tau_pass | tau_block | margin | balanced accuracy (in-sample) |",
    "|----------|-----------|--------|-------------------------------|",
    `| ${num(fitted.tauPass)} | ${num(fitted.tauBlock)} | ${num(fitted.margin)} | ${num(fitted.balancedAccuracy)} |`,
    "",
    "IN-SAMPLE warning: `balancedAccuracy` scores the calibration split the τs were fit on. The",
    "FPR/FNR numbers above are the only out-of-sample quality measures in this report — never",
    "read them beside the balanced accuracy as if they shared a population.",
    "",
    "## OpenAI arm invocation",
    "",
    openaiInvocation,
  ];

  if (!bar.pass) {
    lines.push(
      "",
      "## Pivot note (design addendum §4)",
      "",
      `> ${PIVOT_NOTE}`,
    );
  }

  return lines.join("\n");
}

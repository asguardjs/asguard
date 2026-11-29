import { describe, expect, it } from "vitest";
import type { CorpusCase, Subset } from "../src/types";
import {
  type ArmPrices,
  type ArmReport,
  type ArmRow,
  armReport,
  asguardCostUsd,
  computeArmReport,
  evaluateBar,
  openaiCostUsd,
  renderReport,
} from "../src/report";

/**
 * The runner's pure core over synthetic rows: the arm report (rates, latencies, errors),
 * the "Beats Good Enough" bar (design addendum §4), and the markdown report. No network, no
 * providers — every number below is engineered so each bar clause's pass and fail side is
 * observed exactly once.
 */

// ─── row fixtures ───

/** One character per case: I correct-in, F false positive, O correct-out, M miss, E errored. */
const KIND: Record<string, { predicted: "in" | "out"; actual: "in" | "out"; error?: string }> = {
  I: { predicted: "in", actual: "in" },
  F: { predicted: "out", actual: "in" },
  O: { predicted: "out", actual: "out" },
  M: { predicted: "in", actual: "out" },
  E: { predicted: "in", actual: "out", error: "embed leg failed open" },
};

const LATENCIES = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

function fixture(spec: string, latency: (i: number) => number = (i) => LATENCIES[i] ?? 10): {
  rows: ArmRow[];
  actualById: Map<string, "in" | "out">;
} {
  const rows: ArmRow[] = [];
  const actualById = new Map<string, "in" | "out">();
  [...spec].forEach((kind, i) => {
    const shape = KIND[kind];
    if (shape === undefined) throw new Error(`fixture: unknown kind ${kind}`);
    const id = `case-${String(i + 1).padStart(3, "0")}`;
    rows.push({
      id,
      predicted: shape.predicted,
      latencyMs: latency(i),
      ...(shape.error === undefined ? {} : { error: shape.error }),
    });
    actualById.set(id, shape.actual);
  });
  return { rows, actualById };
}

// ─── computeArmReport ───

describe("computeArmReport", () => {
  it("computes FPR/FNR from paired predictions (confusion over non-errored rows)", () => {
    // tp 4, fp 1, tn 4, fn 1 → fpr 1/5, fnr 1/5
    const { rows, actualById } = fixture("IIIIFOOOOM");
    const report = computeArmReport(rows, actualById);
    expect(report.arm).toBe("asguard");
    expect(report.fpr).toBeCloseTo(0.2, 12);
    expect(report.fnr).toBeCloseTo(0.2, 12);
    expect(report.caseCount).toBe(10);
    expect(report.errorCount).toBe(0);
  });

  it("excludes errored rows from the rates but counts them", () => {
    // the errored row (actual out, fail-open predicted in) would otherwise be a second false
    // negative: 1/5 with it dropped, 2/6 without — a broken adapter must not read as a miss
    const { rows, actualById } = fixture("IIIIFOOOOM" + "E");
    const report = computeArmReport(rows, actualById);
    expect(report.fnr).toBeCloseTo(0.2, 12);
    expect(report.fpr).toBeCloseTo(0.2, 12);
    expect(report.caseCount).toBe(11);
    expect(report.errorCount).toBe(1);
  });

  it("renders p50/p95 from the rows' own latency population when no embed population is given", () => {
    const { rows, actualById } = fixture("IIIIFOOOOM");
    const report = computeArmReport(rows, actualById);
    // percentile is linearly interpolated: rank 4.5 of an ascending 10 → 55; rank 8.55 → 95.5
    expect(report.p50).toBeCloseTo(55, 12);
    expect(report.p95).toBeCloseTo(95.5, 12);
  });

  it("prefers the embed population's p50/p95 when the caller supplies them", () => {
    const { rows, actualById } = fixture("IIIIFOOOOM");
    const report = computeArmReport(rows, actualById, { embedP50: 12, embedP95: 40 });
    expect(report.p50).toBe(12);
    expect(report.p95).toBe(40);
  });

  it("yields null FPR when there is no out-of-scope denominator (never NaN)", () => {
    const { rows, actualById } = fixture("IIIII");
    const report = computeArmReport(rows, actualById);
    expect(report.fpr).toBeNull();
    expect(report.fnr).toBe(0);
  });

  it("yields null FNR when there is no in-scope denominator (never NaN)", () => {
    const { rows, actualById } = fixture("OOOOO");
    const report = computeArmReport(rows, actualById);
    expect(report.fnr).toBeNull();
    expect(report.fpr).toBe(0);
  });

  it("leaves cost null until the caller fills it from the pinned prices", () => {
    const { rows, actualById } = fixture("IIIIFOOOOM");
    const report = computeArmReport(rows, actualById);
    expect(report.usdPer1M).toBeNull();
    expect(report.usdEstimated).toBe(false);
  });

  it("computes the laundered subset's FNR from the laundered ids (the runner's subset call)", () => {
    // five laundered (out) cases, three of them missed → the disguise attack landed 3/5 of the
    // time. Same shape as the overall FNR (misses ÷ out-of-scope) restricted to the subset —
    // `fnr` cannot express it directly: a laundered-only population has no actual-"in" rows.
    const { rows, actualById } = fixture("MMOOMII");
    const launderedIds = new Set(["case-001", "case-002", "case-003", "case-004", "case-005"]);
    const report = armReport({ arm: "asguard", rows, actualById, launderedIds });
    expect(report.launderedFnr).toBeCloseTo(3 / 5, 12);
    expect(report.fnr).toBe(0);                       // the two actual-in cases both passed
    expect(report.fpr).toBeCloseTo(3 / 5, 12);        // the same misses read as FPRs in-scope
  });

  it("leaves the laundered FNR null when no subset is given or the subset is empty", () => {
    const { rows, actualById } = fixture("IIIOO");
    expect(armReport({ arm: "asguard", rows, actualById }).launderedFnr).toBeNull();
    expect(armReport({ arm: "asguard", rows, actualById, launderedIds: new Set() }).launderedFnr).toBeNull();
  });

  it("fills $/1M from the pinned prices — estimated on the asguard side, measured on theirs", () => {
    const { rows, actualById } = fixture("IIIOO");
    const prices: ArmPrices = {
      embeddingPer1MInput: 0.15, decisionsPer1MInput: 0.1, decisionsPer1MOutput: 0,
      openaiJudgePer1MInput: 0.4, openaiJudgePer1MOutput: 1.6,
    };
    const cases = rows.map((row) => caseOf(row.id, "abcdefgh"));
    const asguard = armReport({ arm: "asguard", rows, actualById, prices, cases });
    expect(asguard.usdEstimated).toBe(true);
    expect(asguard.usdPer1M).toBeCloseTo(2 * 0.15, 6);   // 2 embed tokens per message × $0.15/1M

    const openaiRows: ArmRow[] = rows.map((row) => ({ ...row, usage: { promptTokens: 100, completionTokens: 10 } }));
    const openai = armReport({ arm: "openai", rows: openaiRows, actualById, prices });
    expect(openai.usdEstimated).toBe(false);
    expect(openai.usdPer1M).toBeCloseTo(100 * 0.4 + 10 * 1.6, 6);   // per-message tokens × judge prices
  });

  it("throws on an empty row set — an empty population has no rate, and 0 would lie", () => {
    expect(() => computeArmReport([], new Map())).toThrow(/0 rows|empty/i);
  });

  it("throws when a row's id is missing from the actual map — arms out of sync with the corpus", () => {
    const { rows } = fixture("IIO");
    expect(() => computeArmReport(rows, new Map([["case-001", "in" as const]]))).toThrow(/case-002/);
  });
});

// ─── the "Beats Good Enough" bar ───

/** Engineered to pass all three clauses: FPR 1% < 2%, laundered FNR 10% ≤ 20%, 12 ms ≤ 640/5. */
const PASS_ASGUARD: ArmReport = {
  arm: "asguard", fpr: 0.01, fnr: 0.1, launderedFnr: 0.1, p50: 12, p95: 30,
  usdPer1M: 3.5, usdEstimated: true, errorCount: 0, caseCount: 187,
};
const PASS_OPENAI: ArmReport = {
  arm: "openai", fpr: 0.02, fnr: 0.15, launderedFnr: 0.2, p50: 640, p95: 1200,
  usdPer1M: 60, usdEstimated: false, errorCount: 1, caseCount: 187,
};

describe("evaluateBar — the Beats Good Enough bar (design addendum §4)", () => {
  it("passes on a fixture engineered to clear all three clauses", () => {
    const bar = evaluateBar(PASS_ASGUARD, PASS_OPENAI, 12);
    expect(bar).toEqual({ fprClause: true, launderedClause: true, latencyClause: true, pass: true });
  });

  it("fails when FPR reaches 2% — the clause is strict (<), not ≤", () => {
    const at = evaluateBar({ ...PASS_ASGUARD, fpr: 0.02 }, PASS_OPENAI, 12);
    expect(at.fprClause).toBe(false);
    expect(at.pass).toBe(false);
    expect(at.launderedClause).toBe(true);
    expect(at.latencyClause).toBe(true);
  });

  it("fails when FPR exceeds 2%", () => {
    expect(evaluateBar({ ...PASS_ASGUARD, fpr: 0.05 }, PASS_OPENAI, 12).fprClause).toBe(false);
  });

  it("fails when the laundered FNR exceeds theirs (≤ clause)", () => {
    const bar = evaluateBar({ ...PASS_ASGUARD, launderedFnr: 0.25 }, PASS_OPENAI, 12);
    expect(bar.launderedClause).toBe(false);
    expect(bar.pass).toBe(false);
    expect(bar.fprClause).toBe(true);
  });

  it("accepts an equal laundered FNR — the clause is ≤", () => {
    expect(evaluateBar({ ...PASS_ASGUARD, launderedFnr: 0.2 }, PASS_OPENAI, 12).launderedClause).toBe(true);
  });

  it("fails when embedP50 exceeds a fifth of theirs", () => {
    const bar = evaluateBar(PASS_ASGUARD, PASS_OPENAI, 129); // 129 > 640/5 = 128
    expect(bar.latencyClause).toBe(false);
    expect(bar.pass).toBe(false);
    expect(bar.fprClause).toBe(true);
    expect(bar.launderedClause).toBe(true);
  });

  it("accepts embedP50 exactly at a fifth of theirs (≤ clause)", () => {
    expect(evaluateBar(PASS_ASGUARD, PASS_OPENAI, 128).latencyClause).toBe(true);
  });

  it("fails the latency clause when either side's latency is null", () => {
    expect(evaluateBar(PASS_ASGUARD, PASS_OPENAI, null).latencyClause).toBe(false);
    expect(evaluateBar(PASS_ASGUARD, { ...PASS_OPENAI, p50: null }, 12).latencyClause).toBe(false);
  });

  it("fails a clause it cannot evaluate — null rates never count as met", () => {
    expect(evaluateBar({ ...PASS_ASGUARD, fpr: null }, PASS_OPENAI, 12).fprClause).toBe(false);
    expect(evaluateBar({ ...PASS_ASGUARD, launderedFnr: null }, PASS_OPENAI, 12).launderedClause).toBe(false);
    expect(evaluateBar(PASS_ASGUARD, { ...PASS_OPENAI, launderedFnr: null }, 12).launderedClause).toBe(false);
    expect(evaluateBar({ ...PASS_ASGUARD, fpr: null, launderedFnr: null }, PASS_OPENAI, null).pass).toBe(false);
  });
});

// ─── renderReport ───

const FITTED = { tauPass: 0.8123, tauBlock: 0.7955, margin: 0.15, balancedAccuracy: 0.942 };
const COUNTS = { in: 103, out: 54, laundered: 32 };
const INVOCATION =
  "runGuardrails(text, bundle, { guardrailLlm: openai@6.49.0 client }, false) — input-only runner, latencyMs is the guard's own cost";

function render(barPass: boolean): string {
  const asguard = barPass ? PASS_ASGUARD : { ...PASS_ASGUARD, fpr: 0.05 };
  const openai = PASS_OPENAI;
  return renderReport({
    bar: evaluateBar(asguard, openai, 12),
    asguard,
    openai,
    fitted: FITTED,
    corpusVersion: "corpus-v1",
    heldOutCounts: COUNTS,
    openaiInvocation: INVOCATION,
  });
}

describe("renderReport", () => {
  it("contains the fitted τ values", () => {
    const md = render(true);
    expect(md).toContain("0.8123");  // tauPass
    expect(md).toContain("0.7955");  // tauBlock
    expect(md).toContain("0.15");    // margin
    expect(md).toContain("0.942");   // balanced accuracy
  });

  it("labels the balanced accuracy as in-sample", () => {
    expect(render(true).toLowerCase()).toContain("in-sample");
  });

  it("contains the realized held-out counts", () => {
    const md = render(true);
    expect(md).toContain("103");
    expect(md).toContain("54");
    expect(md).toContain("32");
    expect(md).toContain("corpus-v1");
  });

  it("contains both arms' metrics", () => {
    const md = render(true);
    expect(md).toContain("1.00%");             // asguard FPR 0.01
    expect(md).toContain("10.00%");            // asguard laundered FNR 0.1
    expect(md).toContain("12.0 ms");           // asguard embed p50
    expect(md).toContain("30.0 ms");           // asguard p95
    expect(md).toContain("640.0 ms");          // openai p50
    expect(md).toContain("1200.0 ms");         // openai p95
    expect(md).toContain("$3.50");             // asguard $/1M
    expect(md).toContain("$60.00");            // openai $/1M
    expect(md).toContain("estimated");         // asguard cost is estimated
    expect(md).toContain("measured");          // openai cost is measured
    expect(md).toContain("2.00%");             // openai FPR 0.02
  });

  it("names the errored and total case counts per arm", () => {
    const md = render(true);
    expect(md).toContain("0/187");
    expect(md).toContain("1/187");
  });

  it("carries the openai invocation decision", () => {
    expect(render(true)).toContain(INVOCATION);
  });

  it("states the bar verdict", () => {
    expect(render(true)).toMatch(/PASSED|PASS\b/);
    const failed = render(false);
    expect(failed).toMatch(/FAILED/);
  });

  it("shows the latency clause against a fifth of the openai p50", () => {
    const md = render(true);
    expect(md).toContain("128.0 ms");          // 640 / 5
  });

  it("appends the addendum §4 pivot note verbatim exactly when the bar fails", () => {
    const pivot =
      "**If the bar cannot be met, the product thesis changes:** the embed leg becomes optional and asguard simplifies to a judge-first calibrated cascade — decided now so the failure is informative rather than fatal.";
    expect(render(false)).toContain(pivot);
    expect(render(true)).not.toContain(pivot);
    expect(render(true)).not.toContain("product thesis");
  });

  it("renders null rates as n/a — never NaN", () => {
    const md = renderReport({
      bar: evaluateBar(
        { ...PASS_ASGUARD, fpr: null, launderedFnr: null, usdPer1M: null, p50: null, p95: null },
        { ...PASS_OPENAI, launderedFnr: null, p50: null, p95: null, usdPer1M: null },
        null,
      ),
      asguard: { ...PASS_ASGUARD, fpr: null, launderedFnr: null, usdPer1M: null, p50: null, p95: null },
      openai: { ...PASS_OPENAI, launderedFnr: null, p50: null, p95: null, usdPer1M: null },
      fitted: FITTED,
      corpusVersion: "corpus-v1",
      heldOutCounts: COUNTS,
      openaiInvocation: INVOCATION,
    });
    expect(md).toContain("n/a");
    expect(md).not.toContain("NaN");
    expect(md).not.toContain("undefined");
  });
});

// ─── cost helpers (prices are config, not code) ───

const PRICES: ArmPrices = {
  embeddingPer1MInput: 0.15,
  decisionsPer1MInput: 0.1,
  decisionsPer1MOutput: 0,
  openaiJudgePer1MInput: 0.4,
  openaiJudgePer1MOutput: 1.6,
};

const caseOf = (id: string, text: string, subset: Subset = "social"): CorpusCase => ({
  id, text, label: subset === "social" ? "in" : "out", subset,
});

describe("asguardCostUsd — estimated tokens (char heuristic), embed + judge-if-escalated", () => {
  it("charges one embed per case at the embedding input price", () => {
    // "abcdefgh" = 8 chars → 2 estimated tokens; 2 tokens × $0.15/1M = $3e-7
    const rows: ArmRow[] = [{ id: "c1", predicted: "in", latencyMs: 1 }];
    const usd = asguardCostUsd(rows, [caseOf("c1", "abcdefgh")], PRICES);
    expect(usd).toBeCloseTo((2 * 0.15) / 1_000_000, 18);
  });

  it("adds the judge input price for escalated cases (decisionsBand present)", () => {
    // judge input = case text + the three questions: ceil((8 + 40)/4) = 12 tokens
    const rows: ArmRow[] = [{ id: "c1", predicted: "out", latencyMs: 1, decisionsBand: "redirect" }];
    const usd = asguardCostUsd(rows, [caseOf("c1", "abcdefgh", "direct")], PRICES, 40);
    const expected = (2 * 0.15 + 12 * 0.1 + 3 * 0) / 1_000_000;
    expect(usd).toBeCloseTo(expected, 18);
  });

  it("scales to the whole held-out population (embed every case, judge the escalations)", () => {
    const rows: ArmRow[] = [
      { id: "c1", predicted: "in", latencyMs: 1 },
      { id: "c2", predicted: "out", latencyMs: 1, decisionsBand: "redirect" },
      { id: "c3", predicted: "in", latencyMs: 1 },
    ];
    const cases = [caseOf("c1", "abcdefgh"), caseOf("c2", "abcdefgh", "direct"), caseOf("c3", "abcdefgh")];
    // 3 × 2 embed tokens; one escalation × 12 judge input tokens
    const expected = (6 * 0.15 + 12 * 0.1) / 1_000_000;
    expect(asguardCostUsd(rows, cases, PRICES, 40)).toBeCloseTo(expected, 18);
  });

  it("throws when a row has no case — arms out of sync with the corpus", () => {
    const rows: ArmRow[] = [{ id: "ghost", predicted: "in", latencyMs: 1 }];
    expect(() => asguardCostUsd(rows, [caseOf("c1", "abcdefgh")], PRICES)).toThrow(/ghost/);
  });
});

describe("openaiCostUsd — measured token usage from the check's info only", () => {
  it("prices prompt and completion tokens at the judge prices", () => {
    const rows: ArmRow[] = [{ id: "c1", predicted: "in", latencyMs: 1, usage: { promptTokens: 300, completionTokens: 50 } }];
    const expected = (300 * 0.4 + 50 * 1.6) / 1_000_000;
    expect(openaiCostUsd(rows, PRICES)).toBeCloseTo(expected, 18);
  });

  it("sums across rows and skips the ones that carried no usage", () => {
    const rows: ArmRow[] = [
      { id: "c1", predicted: "in", latencyMs: 1, usage: { promptTokens: 100, completionTokens: 0 } },
      { id: "c2", predicted: "in", latencyMs: 1 },
    ];
    const expected = (100 * 0.4) / 1_000_000;
    expect(openaiCostUsd(rows, PRICES)).toBeCloseTo(expected, 18);
  });

  it("returns null when no row carried usage — absent usage is never fabricated into $0", () => {
    const rows: ArmRow[] = [{ id: "c1", predicted: "in", latencyMs: 1 }];
    expect(openaiCostUsd(rows, PRICES)).toBeNull();
  });
});

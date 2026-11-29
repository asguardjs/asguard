import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_CONFIG } from "@triptip-org/asguard-core";
import { fitTau, MARGIN_GRID } from "./calibrate";
import { loadJudgeQuestions, buildAsguardArm } from "./arms/asguardArm";
import { runOpenAIArm } from "./arms/openaiArm";
import {
  armReport,
  evaluateBar,
  PIVOT_NOTE,
  renderReport,
  type ArmName,
  type ArmPrices,
  type ArmReport,
  type ArmRow,
  type BarVerdict,
} from "./report";
import { percentile } from "./stats";
import { splitCorpus, validateCorpus } from "./corpus";
import { HELD_OUT_QUOTAS, type CorpusCase, type SeedCluster } from "./types";
import { loadGuardrailBundle } from "./arms/openaiArm";

/**
 * The benchmark runner — the assembly Task 8 exists for. Flow (plan Task 8):
 *
 *   env keys → load + validate both pinned configs → load + validate corpus →
 *   split (print realized held-out counts) →
 *   asguard: seed → embedScoresFor(calibration) → fitTau → embedLatenciesFor(held-out) →
 *   runCascade(held-out) → openai: runOpenAIArm(held-out) → armReport ×2 →
 *   evaluateBar → write bench/results/report.md + results.json (ids + errored causes only) →
 *   console summary → errored-cause lines + 5% gate
 *
 * The two arm reports go through {@link armReport} — `computeArmReport`'s metrics plus the
 * laundered subset's FNR and the pinned prices' $/1M. Embed passes are retried exactly once
 * (Task 6 ruling); a second failure aborts the run naming the error.
 *
 * IO lives here and only here; the numbers come from `report.ts` and the arms. Live runs are
 * operator action (provider keys) — CI never calls the providers.
 */

/**
 * The corpus version the split salt is keyed on — LOAD-BEARING and single-sourced: it decides
 * both `validateCorpus` and the deterministic split, so it is never retyped at a call site
 * (Task 2/3 carry). `bench/config.json` asserts the same value (test/config.test.ts).
 */
export const CORPUS_VERSION = "corpus-v1";

/** A run with more errored cases than this is a broken arm, not a benchmark result: exit 1. */
export const ERROR_RATE_MAX = 0.05;

/** One errored (fail-open) case: its id plus the arm's own diagnostic string — never corpus text. */
export interface ErroredCase {
  id: string;
  error: string;
}

/** Per arm, the errored cases' causes — ids and diagnostic strings only, no case text. */
export type ErroredCases = { asguard: ErroredCase[]; openai: ErroredCase[] };

/**
 * The 5% error gate, strict: at exactly 5% the run is still a measurement, above it the run is
 * not. Exported for `test/run.test.ts`'s boundary test; `main()` calls it per arm report
 * (whose `caseCount` is always ≥ 1 — `buildReport` refuses an empty population).
 */
export function gateTrips(errorCount: number, caseCount: number): boolean {
  return errorCount / caseCount > ERROR_RATE_MAX;
}

/**
 * The report's gate marker: appended to `report.md` (and mirrored by `gateTripped` in
 * `results.json`) so a broken-provider run cannot be quoted as a measurement.
 */
export function gateMarker(arm: ArmName, errored: number, cases: number): string {
  const rate = ((errored / cases) * 100).toFixed(1);
  return `> ⚠ GATE TRIPPED: ${arm} — ${errored} of ${cases} cases errored (${rate}%) — this measurement is unusable; fix providers before quoting.`;
}

/** The errored rows' id + the arm's own diagnostic string — the cause travels, the case text does not. */
function erroredCases(rows: readonly ArmRow[]): ErroredCase[] {
  return rows
    .filter((row) => row.error !== undefined)
    .map((row) => ({ id: row.id, error: row.error as string }));
}

/** Where the repo's bench directory is, from either the repo root or packages/bench cwd. */
function benchDir(): string {
  for (const candidate of ["bench", "../../bench"]) {
    const stats = statSync(resolve(candidate), { throwIfNoEntry: false });
    if (stats?.isDirectory()) return resolve(candidate);
  }
  return resolve("bench");
}

function readJson<T>(path: string, what: string): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (err) {
    throw new Error(`${what} is unreadable at ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ─── env keys ───

const REQUIRED_KEYS = [
  { name: "GEMINI_API_KEY", feeds: "the asguard arm — Gemini embeddings + decisions legs" },
  { name: "OPENAI_API_KEY", feeds: "the openai arm — the gpt-4.1-mini judge behind `Off Topic Prompts`" },
];

/** Exits non-zero naming every missing key and what it feeds — never a module or SDK error. */
function requireKeys(): void {
  const missing = REQUIRED_KEYS.filter((key) => (process.env[key.name] ?? "").trim().length === 0);
  if (missing.length === 0) return;
  console.error("the benchmark needs provider keys (live run — CI never calls providers). Set:");
  for (const key of missing) console.error(`  ${key.name} — ${key.feeds}`);
  process.exit(1);
}

// ─── embed-pass retry (Task 6 review ruling) ───

/**
 * An embed pass is retried exactly once on rejection — transient 429/5xx must not sink a
 * run that took minutes — and a second failure fails the run loudly, naming the underlying
 * error. A silently dropped embed row would shift the quantiles the τ fit rests on, so this
 * is fail-LOUD, never fail-soft.
 */
export async function embedWithRetry<T>(pass: () => Promise<T>, label: string): Promise<T> {
  try {
    return await pass();
  } catch (first) {
    const firstMessage = first instanceof Error ? first.message : String(first);
    console.error(`${label} failed (${firstMessage}) — retrying once`);
    try {
      return await pass();
    } catch (second) {
      const secondMessage = second instanceof Error ? second.message : String(second);
      throw new Error(`${label} failed twice; last error: ${secondMessage}`, { cause: second });
    }
  }
}

// ─── the committed config (prices are config, not code) ───

interface BenchConfig {
  corpusVersion?: unknown;
  prices?: Partial<ArmPrices>;
  priceNote?: unknown;
  timeoutEmbedMs?: unknown;
  splitSaltRecorded?: unknown;
}

/**
 * Reads the pinned prices. A missing or malformed price block does not stop the run — the bar
 * does not need dollars — but the cost column renders `n/a` and the run says so, rather than
 * reporting a number nobody pinned.
 */
function readPrices(config: BenchConfig): ArmPrices | undefined {
  const prices = config.prices ?? {};
  const keys: Array<keyof ArmPrices> = [
    "embeddingPer1MInput",
    "decisionsPer1MInput",
    "decisionsPer1MOutput",
    "openaiJudgePer1MInput",
    "openaiJudgePer1MOutput",
  ];
  const missing = keys.filter((key) => typeof prices[key] !== "number" || !Number.isFinite(prices[key] as number));
  if (missing.length > 0) {
    console.error(`bench config carries no usable prices (missing/invalid: ${missing.join(", ")}) — cost renders n/a`);
    return undefined;
  }
  return prices as ArmPrices;
}

/**
 * The committed config IS the benchmark definition: it pins the judge questions the asguard
 * arm runs on (the arm's fallback trio phrases the same scope in different words, so a
 * degraded run would report numbers the corpus was never built for) and the pinned prices.
 * A missing file is therefore a broken checkout, not a valid degraded run — refuse rather
 * than produce an official-looking report.md from fallback data. (Unreadable/malformed JSON
 * throws through {@link readJson} the same way.)
 */
export function readBenchConfig(path: string): BenchConfig {
  if (!existsSync(path)) {
    throw new Error(
      `bench/config.json is missing at ${path} — the committed config defines the benchmark; refusing to run degraded`,
    );
  }
  return readJson<BenchConfig>(path, "bench config");
}

/**
 * Pre-flight for the openai arm's pinned bundle, with the same refuse-early discipline as
 * `bench/config.json` above: `runOpenAIArm` loads (and throws on) the same file too, but it
 * only runs AFTER the asguard arm has spent minutes of provider time — so the bundle is
 * validated here, before the first network call, and a malformed config costs nothing.
 */
function preflightOpenaiConfig(path: string): void {
  loadGuardrailBundle(path);
}

// ─── output ───

interface ResultsFile {
  corpusVersion: string;
  splitSalt: number;
  generatedAt: string;
  heldOutCounts: { in: number; out: number; laundered: number };
  calibrationIds: string[];
  heldOutIds: string[];
  errored: ErroredCases;
  /** True when the 5% error gate tripped for either arm — the run is not a usable measurement. */
  gateTripped: boolean;
  bar: BarVerdict;
  asguard: Omit<ArmReport, "arm">;
  openai: Omit<ArmReport, "arm">;
}

/**
 * Ids plus the arms' own diagnostic error strings — corpus text never lands in the results
 * file. An errored case's `error` is what the arm recorded when it failed open (a provider or
 * adapter message), which is the only way `results.json` can explain why a rate rests on fewer
 * cases than the held-out count.
 */
function resultsFile(args: {
  splitSalt: number;
  generatedAt: string;
  heldOutCounts: { in: number; out: number; laundered: number };
  calibrationIds: string[];
  heldOutIds: string[];
  bar: BarVerdict;
  asguard: ArmReport;
  openai: ArmReport;
  errored: ErroredCases;
  gateTripped: boolean;
}): ResultsFile {
  const stripArm = ({ arm: _arm, ...rest }: ArmReport): Omit<ArmReport, "arm"> => rest;
  return {
    corpusVersion: CORPUS_VERSION,
    splitSalt: args.splitSalt,
    generatedAt: args.generatedAt,
    heldOutCounts: args.heldOutCounts,
    calibrationIds: args.calibrationIds,
    heldOutIds: args.heldOutIds,
    errored: args.errored,
    gateTripped: args.gateTripped,
    bar: args.bar,
    asguard: stripArm(args.asguard),
    openai: stripArm(args.openai),
  };
}

function methodology(args: {
  config: BenchConfig;
  prices: ArmPrices | undefined;
  questions: readonly [string, string, string];
  timeoutEmbedMs: number;
  errored: ErroredCases;
  asguard: ArmReport;
  openai: ArmReport;
  costNote: string;
}): string[] {
  const priceRow = (label: string, value: number | undefined): string =>
    `| ${label} | ${typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(2)}` : "n/a"} |`;
  return [
    "## Methodology & pinned configuration",
    "",
    `- corpus \`${CORPUS_VERSION}\` in-repo; deterministic 40/60 hash split keyed on the corpus version,`,
    `  first salt that meets the held-out quotas (${HELD_OUT_QUOTAS.in}/${HELD_OUT_QUOTAS.out}/${HELD_OUT_QUOTAS.laundered}).`,
    "- τ fit on the calibration split ONLY (2nd-percentile pass/block quantiles; margin = balanced-accuracy",
    `  argmax over the frozen grid [${MARGIN_GRID.join(", ")}], ties to the larger margin). FPR/FNR are`,
    "  held-out; `balancedAccuracy` is in-sample and labeled as such in the report.",
    `- rates over non-errored cases; errored (fail-open) cases counted separately — asguard ${args.asguard.errorCount},`,
    `  openai ${args.openai.errorCount}, gate ${ERROR_RATE_MAX * 100}% of a run.`,
    `- embed passes retried exactly once; a second failure aborts the run naming the error. Embed timeout in`,
    `  effect: ${args.timeoutEmbedMs} ms (core default ${DEFAULT_CONFIG.timeoutEmbedMs} ms; operator-tunable via bench/config.json).`,
    "- asguard $/1M: estimated (≈4 chars/token; one embed per message + judge input on escalations,",
    `  judge prompt overhead ${args.questions.join(" ").length} chars = the three questions; ${args.costNote})`,
    "- openai $/1M: measured from the check's own `info.token_usage`; absent usage renders n/a, never $0.",
    "- shared scope: the judge's Q1 embeds the same scope statement the openai guardrail's",
    "  `system_prompt_details` carries (asserted by test/config.test.ts).",
    "",
    "| price | $/1M |",
    "|-------|------|",
    priceRow("gemini-embedding-001, input", args.prices?.embeddingPer1MInput),
    priceRow("gemini decisions, input", args.prices?.decisionsPer1MInput),
    priceRow("gemini decisions, output", args.prices?.decisionsPer1MOutput),
    priceRow("gpt-4.1-mini judge, input", args.prices?.openaiJudgePer1MInput),
    priceRow("gpt-4.1-mini judge, output", args.prices?.openaiJudgePer1MOutput),
    "",
    typeof args.config.priceNote === "string" ? `> ${args.config.priceNote as string}` : "> prices unpinned in config",
    "",
    `Errored case ids — asguard: ${JSON.stringify(args.errored.asguard.map((entry) => entry.id))};`
      + ` openai: ${JSON.stringify(args.errored.openai.map((entry) => entry.id))}`,
    typeof args.config.splitSaltRecorded === "number"
      ? `Recorded split salt from a previous run: ${args.config.splitSaltRecorded}`
      : "No split salt recorded yet in bench/config.json (optional `splitSaltRecorded`).",
  ];
}

// ─── the run ───

async function main(): Promise<void> {
  requireKeys();
  const geminiKey = process.env["GEMINI_API_KEY"] as string;
  const openaiKey = process.env["OPENAI_API_KEY"] as string;

  const bench = benchDir();
  const config = readBenchConfig(join(bench, "config.json"));
  if (typeof config.corpusVersion === "string" && config.corpusVersion !== CORPUS_VERSION) {
    throw new Error(`bench config pins corpus ${config.corpusVersion} but the runner benchmarks ${CORPUS_VERSION}`);
  }
  const prices = readPrices(config);
  const questions = loadJudgeQuestions();
  const timeoutEmbedMs = typeof config.timeoutEmbedMs === "number" && config.timeoutEmbedMs > 0
    ? config.timeoutEmbedMs
    : DEFAULT_CONFIG.timeoutEmbedMs;
  preflightOpenaiConfig(join(bench, "openai.config.json"));

  // ── corpus ──
  const cases = readJson<CorpusCase[]>(join(bench, "corpus", "corpus.json"), "corpus");
  const seeds = readJson<SeedCluster[]>(join(bench, "corpus", "seeds.json"), "seed clusters");
  const violations = validateCorpus(cases, seeds, CORPUS_VERSION);
  if (violations.length > 0) {
    console.error(`corpus ${CORPUS_VERSION} is invalid (${violations.length} violation(s)):`);
    for (const violation of violations) console.error(`  - ${violation}`);
    throw new Error("corpus validation failed — refusing to benchmark a corpus that leaks or under-fills its quotas");
  }
  const split = splitCorpus(cases, CORPUS_VERSION);
  const counts = {
    in: split.heldOut.filter((c) => c.label === "in").length,
    out: split.heldOut.filter((c) => c.label === "out").length,
    laundered: split.heldOut.filter((c) => c.subset === "laundered").length,
  };
  console.log(`corpus ${CORPUS_VERSION}: ${cases.length} cases, ${seeds.length} seed clusters, split salt ${split.salt}`);
  console.log(
    `held-out: in ${counts.in} · out ${counts.out} · laundered ${counts.laundered} (quota ≥ `
    + `${HELD_OUT_QUOTAS.in}/${HELD_OUT_QUOTAS.out}/${HELD_OUT_QUOTAS.laundered})`,
  );
  console.log(`calibration: ${split.calibration.length} cases`);

  // ── asguard arm ──
  // The τs are fit FROM the arm's own scores, but an arm is built WITH them — so the
  // calibration pass runs on a throwaway build (embed scores do not depend on τ; only the
  // banding does), and every measured pass runs on the rebuild carrying the fitted values.
  // Each build re-seeds its own in-memory store: the seed block is paid twice, on purpose.
  const placeholderFit = {
    tauPass: DEFAULT_CONFIG.tauPass,
    tauBlock: DEFAULT_CONFIG.tauBlock,
    margin: DEFAULT_CONFIG.margin,
    balancedAccuracy: 0,
  };
  const calibrationArm = buildAsguardArm({ apiKey: geminiKey, seeds, fitted: placeholderFit });
  const scores = await embedWithRetry(() => calibrationArm.embedScoresFor(split.calibration), "calibration embed pass");
  const fitted = fitTau(scores);
  console.log(
    `fitted τ (in-sample): tauPass ${fitted.tauPass} · tauBlock ${fitted.tauBlock} · margin ${fitted.margin}`
    + ` · balancedAccuracy ${fitted.balancedAccuracy}`,
  );

  const arm = buildAsguardArm({ apiKey: geminiKey, seeds, fitted });
  const embedLatencies = await embedWithRetry(() => arm.embedLatenciesFor(split.heldOut), "embed p50 pass");
  if (embedLatencies.length === 0) {
    throw new Error("embed p50 pass produced no latencies — the embed population is empty");
  }
  const cascadeRows = await arm.runCascade(split.heldOut);
  if (cascadeRows.length === 0) {
    throw new Error("asguard cascade pass produced no rows — the held-out population is empty");
  }

  // ── openai arm ──
  const openaiRows = await runOpenAIArm(split.heldOut, {
    configPath: join(bench, "openai.config.json"),
    apiKey: openaiKey,
  });

  // ── reports + bar ──
  const actualById = new Map(split.heldOut.map((c) => [c.id, c.label] as const));
  const launderedIds = new Set(split.heldOut.filter((c) => c.subset === "laundered").map((c) => c.id));
  const ascending = (a: number, b: number) => a - b;
  const embedP50 = percentile([...embedLatencies].sort(ascending), 0.5);
  const embedP95 = percentile([...embedLatencies].sort(ascending), 0.95);

  const asguard = armReport({
    arm: "asguard",
    rows: cascadeRows,
    actualById,
    launderedIds,
    prices,
    cases: split.heldOut,
    judgeOverheadChars: questions.join(" ").length,
    embedP50,
    embedP95,
  });
  const openai = armReport({ arm: "openai", rows: openaiRows, actualById, launderedIds, prices });
  const bar = evaluateBar(asguard, openai, embedP50);

  const errored: ErroredCases = {
    asguard: erroredCases(cascadeRows),
    openai: erroredCases(openaiRows),
  };
  const gates = [asguard, openai].map((summary) => ({
    arm: summary.arm,
    errored: summary.errorCount,
    cases: summary.caseCount,
    tripped: gateTrips(summary.errorCount, summary.caseCount),
  }));
  const trippedGates = gates.filter((gate) => gate.tripped);
  const generatedAt = new Date().toISOString();

  // ── write bench/results/{report.md,results.json} ──
  const invocation =
    "standalone input-only runner: `runGuardrails(text, bundle, { guardrailLlm: openai@6 client }, false)` per"
    + " message — no model call of its own, so `latencyMs` IS the guard's wall-clock cost and `usage` comes only"
    + " from the check's `info.token_usage` (pinned config: bench/openai.config.json, gpt-4.1-mini, threshold 0.7).";
  const markdown = [
    `# asguard benchmark report — ${CORPUS_VERSION}`,
    "",
    `Generated ${generatedAt} · split salt ${split.salt} · held-out in ${counts.in} / out ${counts.out} / laundered ${counts.laundered}`,
    "",
    renderReport({ bar, asguard, openai, fitted, corpusVersion: CORPUS_VERSION, heldOutCounts: counts, openaiInvocation: invocation }),
    "",
    ...methodology({
      config,
      prices,
      questions,
      timeoutEmbedMs,
      errored,
      asguard,
      openai,
      costNote: prices === undefined ? "prices unpinned in bench/config.json — cost renders n/a" : "prices pinned below",
    }),
    // the gate marker rides in the report itself, so a broken run is never quoted as a measurement
    ...(trippedGates.length === 0
      ? []
      : ["", ...trippedGates.map((gate) => gateMarker(gate.arm, gate.errored, gate.cases))]),
    "",
  ].join("\n");

  const resultsDir = join(bench, "results");
  mkdirSync(resultsDir, { recursive: true });
  const reportPath = join(resultsDir, "report.md");
  const resultsPath = join(resultsDir, "results.json");
  writeFileSync(reportPath, markdown, "utf8");
  writeFileSync(
    resultsPath,
    `${JSON.stringify(
      resultsFile({
        splitSalt: split.salt,
        generatedAt,
        heldOutCounts: counts,
        calibrationIds: split.calibration.map((c) => c.id),
        heldOutIds: split.heldOut.map((c) => c.id),
        bar,
        asguard,
        openai,
        errored,
        gateTripped: trippedGates.length > 0,
      }),
      null,
      2,
    )}\n`,
    "utf8",
  );

  // ── console summary ──
  console.log("");
  console.log(`bar: ${bar.pass ? "PASSED" : "FAILED"} (FPR ${bar.fprClause} · laundered ${bar.launderedClause} · latency ${bar.latencyClause})`);
  for (const summary of [asguard, openai]) {
    console.log(
      `${summary.arm.padEnd(8)} FPR ${fmt(summary.fpr)} · FNR ${fmt(summary.fnr)} · laundered FNR ${fmt(summary.launderedFnr)}`
      + ` · p50 ${fmt(summary.p50)} ms · p95 ${fmt(summary.p95)} ms`
      + ` · $/1M ${summary.usdPer1M === null ? "n/a" : `$${summary.usdPer1M.toFixed(2)}${summary.usdEstimated ? " (est)" : ""}`}`
      + ` · errored ${summary.errorCount}/${summary.caseCount}`,
    );
  }
  console.log(`embed p50 ${embedP50.toFixed(1)} ms (bar clause) · embed p95 ${embedP95.toFixed(1)} ms`);
  console.log(`wrote ${reportPath}`);
  console.log(`wrote ${resultsPath}`);
  if (!bar.pass) {
    console.log("");
    console.log(PIVOT_NOTE);
  }

  // Why each errored case failed, loud at the end of the run — the same strings results.json
  // carries (ids + the arms' diagnostic messages; corpus text is never printed either).
  for (const [arm, entries] of [["asguard", errored.asguard], ["openai", errored.openai]] as const) {
    for (const entry of entries) console.error(`${arm} errored ${entry.id}: ${entry.error}`);
  }

  for (const gate of gates) {
    if (!gate.tripped) continue;
    console.error(
      `${gate.arm} arm errored on ${gate.errored} of ${gate.cases} held-out cases`
      + ` (> ${ERROR_RATE_MAX * 100}%) — the run is not a usable measurement`,
    );
    process.exitCode = 1;
  }
}

const fmt = (value: number | null): string => (value === null ? "n/a" : value.toPrecision(3));

// Run only when invoked directly (the `bench` script, `tsx src/run.ts`, or the built dist file);
// a bare import — the tests read CORPUS_VERSION from here — must not start a live run.
if (/(^|\/)(src\/run\.ts|dist\/run\.js)$/.test(process.argv[1] ?? "")) {
  void main();
}

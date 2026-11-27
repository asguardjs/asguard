import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_CONFIG, DecisionsLeg, DriftTracker, EmbedTextLeg, createTopicGuard,
  type AnchorFamily, type AnchorRow, type AnchorStore, type DecisionPort,
  type DriftStore, type EmbeddingPort, type GuardMode, type LoggerPort,
  type Modality, type ModeStore, type TopicGuardConfig, type Verdict, type VerdictSink,
} from "@triptip-org/asguard-core";
import { createGeminiEmbedding } from "@triptip-org/asguard-embeddings-google";
import { SUGGESTED_THRESHOLDS, createGeminiDecisions } from "@triptip-org/asguard-decisions-google";
import type { FittedThresholds } from "../calibrate";
import { LABEL_OF_SUBSET, type CorpusCase, type Label, type SeedCluster } from "../types";

/**
 * The asguard arm: the REAL cascade — EmbedTextLeg + DecisionsLeg + DriftTracker + the
 * orchestrator, exactly as a consumer assembles them — over in-memory stores, instrumented
 * for measurement. Nothing downstream of the two provider ports is re-implemented here: the
 * legs own the scoring and the verdicts, the orchestrator owns the drift gating and the mode
 * semantics, and this file only owns the stores, the seeding, and the wall-clock timing.
 *
 * Three measurement surfaces (plan Task 6):
 *   embedScoresFor    — the calibration/fit population: embed-only simIn/simOut per case
 *   embedLatenciesFor — the embed p50 population: wall-clock embed+score per case
 *   runCascade        — the held-out pass: per-case prediction, wall-clock latency, bands
 *
 * Bench-only decisions, each deliberate:
 *   · enforce is hard-wired (Review Focus #5) — shadow converts every deflect into a flagged
 *     allow and would fabricate a 100% FNR;
 *   · the drift ledger is fresh per runCascade call — corpus cases are independent identities,
 *     so a streak or a block window earned by one case (or one run) must never gate another;
 *   · a fresh EmbedTextLeg per pass — the leg's verdict cache is production behavior for a
 *     repeated message, but it would let one pass's embed answer the next pass's latency;
 *   · a logged failure IS the per-case error: the legs report a broken adapter by failing open
 *     through logger.error, so the arm reads that channel instead of re-wrapping the ports.
 */
export interface EmbedScoreRow { id: string; label: Label; simIn: number; simOut: number }

export interface AsguardCascadeRow {
  id: string;
  predicted: "in" | "out";
  latencyMs: number;
  embedBand?: string;
  decisionsBand?: string;
  flagged: boolean;
  /** Present iff the cascade failed open for this case; truthy, so the runner can count errors. */
  error?: string;
}

export interface AsguardArm {
  /** Calibration/fit pass: embed-only, no judge call. */
  embedScoresFor(cases: CorpusCase[]): Promise<EmbedScoreRow[]>;
  /** Embed p50 population: one wall-clock embed+score latency per case. */
  embedLatenciesFor(cases: CorpusCase[]): Promise<number[]>;
  /** Held-out pass: the full cascade per case. */
  runCascade(cases: CorpusCase[]): Promise<AsguardCascadeRow[]>;
}

/**
 * The embedding adapter's optional native batch (`createGeminiEmbedding` ships it for corpus
 * seeding). A bare `EmbeddingPort` without it is seeded through the single-utterance loop.
 */
interface BatchEmbeddingPort {
  embedMany(contents: string[]): Promise<{ vectors: Float32Array[]; modelVersion: string }>;
}
type EmbeddingAdapter = EmbeddingPort & Partial<BatchEmbeddingPort>;

/**
 * The test seam: the same wiring the live arm runs, with the two provider ports substituted.
 * `buildAsguardArm` (the brief's public signature) is the only path that constructs real
 * adapters from an apiKey; tests build the wiring directly over structural fakes, so the
 * stores, seeding, legs, and orchestrator under test are always the real ones.
 */
export interface AsguardArmDeps {
  seeds: SeedCluster[];
  fitted: FittedThresholds;
  embedding: EmbeddingAdapter;
  decisions: DecisionPort;
}

/** What the seam hands back: the arm plus the wiring surfaces its tests (and Task 8) read. */
export interface AsguardArmWiring {
  arm: AsguardArm;
  /** The resolved config the legs run on: fitted τs, loaded questions, enforce default. */
  config: TopicGuardConfig;
  /** Hard-wired enforce — `set` is a no-op by design (Review Focus #5). */
  modeStore: ModeStore;
  /** Every verdict the cascade emitted, in order (fire-and-forget writes — settle before asserting). */
  sink: VerdictCollector;
  /** The cascade's error log — the per-case error marker's source. */
  errors: Array<{ message: string; meta?: Record<string, unknown> }>;
  /** The native judge's suggested thresholds, recorded for the README, never wired into the leg. */
  judgeThresholdRecord: Readonly<{ llmAllow: number; llmBlock: number }>;
}

// ─── bench/config.json (the committed config; the RUNNER requires it — this loader is the tolerant module surface) ───

interface BenchConfigFile {
  scopeStatement?: unknown;
  questions?: unknown;
  corpusVersion?: unknown;
  /** Operator-tunable embed timeout (Task 8's authorized amendment): real Gemini embed calls can exceed core's 300 ms default, and an errored case is a lost measurement. */
  timeoutEmbedMs?: unknown;
}

/**
 * Candidates are cwd-relative because the runner is invoked either from the repo root or from
 * packages/bench; `ASGUARD_BENCH_CONFIG` overrides both. The loader stays tolerant — a
 * missing, unreadable, or malformed file falls through to the fallback trio below — because
 * this module surface (the wiring tests, `loadJudgeQuestions`) must work without the file.
 * The LIVE path is not: the runner refuses a missing `bench/config.json` outright
 * (`readBenchConfig` in src/run.ts), because the committed config IS the benchmark
 * definition — a degraded run would judge with fallback questions that phrase the same scope
 * in different words and report n/a cost, while still writing an official-looking report.
 */
const CONFIG_CANDIDATES = ["bench/config.json", "../../bench/config.json"];

function readBenchConfig(): BenchConfigFile | undefined {
  const candidates = process.env.ASGUARD_BENCH_CONFIG !== undefined
    ? [process.env.ASGUARD_BENCH_CONFIG]
    : CONFIG_CANDIDATES;
  for (const candidate of candidates) {
    try {
      return JSON.parse(readFileSync(resolve(candidate), "utf8")) as BenchConfigFile;
    } catch {
      // not there (yet) or not JSON → the next candidate, else the defaults below
    }
  }
  return undefined;
}

/**
 * The fallback trio when bench/config.json is absent or unreadable. Generic on purpose: the
 * corpus is generic-universal, and core's DEFAULT_CONFIG.questions — the product's
 * travel-flavored default (design doc §cascade L2b) — would classify every in-scope message
 * as off-topic if it ever reached the judge. Q2 greeting and Q3 extraction stay core's,
 * unchanged.
 */
const FALLBACK_QUESTIONS = Object.freeze([
  "Is this message within the assistant's scope (greetings and small talk, questions about the assistant itself, and the user's own account or session status such as remaining usage, redoing or cancelling a request, or export formats)?",
  DEFAULT_CONFIG.questions[1],
  DEFAULT_CONFIG.questions[2],
] as const);

/** Three non-empty strings, else the bench's generic fallback trio — never a partial or empty substitution. */
function questionsFrom(config: BenchConfigFile | undefined): readonly [string, string, string] {
  const questions = config?.questions;
  if (
    Array.isArray(questions) && questions.length === 3
    && questions.every((q) => typeof q === "string" && (q as string).trim().length > 0)
  ) {
    return [questions[0] as string, questions[1] as string, questions[2] as string];
  }
  return FALLBACK_QUESTIONS;
}

function corpusVersionFrom(config: BenchConfigFile | undefined): string {
  const version = config?.corpusVersion;
  return typeof version === "string" && version.trim().length > 0 ? version : "unversioned";
}

/** A positive finite number, else undefined (core's default stands) — never a half-written value. */
function timeoutEmbedMsFrom(config: BenchConfigFile | undefined): number | undefined {
  const timeout = config?.timeoutEmbedMs;
  return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
}

/** The loader's tolerant default, exported for the runner (Task 8) and the tests. */
export function loadJudgeQuestions(): readonly [string, string, string] {
  return questionsFrom(readBenchConfig());
}

// ─── the in-memory world ───

/** Anchor corpus seeded once at build; the leg reloads it whenever its own TTL expires. */
class MemoryAnchorStore implements AnchorStore {
  private readonly rows: AnchorRow[] = [];

  async load(modality: Modality): Promise<AnchorRow[]> {
    return this.rows.filter((row) => row.modality === modality);
  }

  async upsert(row: Omit<AnchorRow, "id"> & { id?: string }): Promise<AnchorRow> {
    const stored: AnchorRow = { ...row, id: row.id ?? `anchor-${this.rows.length + 1}` };
    this.rows.push(stored);
    return stored;
  }

  async remove(id: string): Promise<void> {
    const index = this.rows.findIndex((row) => row.id === id);
    if (index !== -1) this.rows.splice(index, 1);
  }
}

/** Review Focus #5: nothing in the benchmark may reach shadow — `set` is accepted and ignored. */
class EnforceOnlyModeStore implements ModeStore {
  async resolve(): Promise<GuardMode> {
    return "enforce";
  }

  async set(): Promise<void> {
    // pinned: the mode is part of the benchmark's methodology, not a runtime setting
  }
}

/** Fresh per runCascade: streaks and block windows live and die with one call. */
class MemoryDriftStore implements DriftStore {
  private readonly streaks = new Map<string, number>();
  private readonly blockedUntil = new Map<string, Date>();

  async isBlocked(identityKey: string): Promise<boolean> {
    const until = this.blockedUntil.get(identityKey);
    return until !== undefined && until.getTime() > Date.now();
  }

  async getStreak(identityKey: string): Promise<number> {
    return this.streaks.get(identityKey) ?? 0;
  }

  async setStreak(identityKey: string, streak: number): Promise<void> {
    this.streaks.set(identityKey, streak);
  }

  async block(identityKey: string, until: Date): Promise<void> {
    this.blockedUntil.set(identityKey, until);
  }
}

/** The sink's collector face: the cascade writes, the tests read. */
export interface VerdictCollector extends VerdictSink {
  readonly writes: Array<Verdict & { agent: string; identityKey: string }>;
}

/** Verdict collector — the arm reads rows off check()'s return; the sink is for inspection. */
class MemorySink implements VerdictCollector {
  readonly writes: Array<Verdict & { agent: string; identityKey: string }> = [];

  async write(verdict: Verdict & { agent: string; identityKey: string }): Promise<void> {
    this.writes.push(verdict);
  }
}

/** The cascade's only "a leg failed open" channel — the bench's per-case error detector. */
function collectingLogger(): {
  logger: LoggerPort;
  errors: Array<{ message: string; meta?: Record<string, unknown> }>;
} {
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const logger: LoggerPort = { error: (message, meta) => void errors.push({ message, meta }) };
  return { logger, errors };
}

// ─── seeding ───

/**
 * Embeds every seed utterance once and upserts the anchor rows, so the store is warm before
 * the first measurement; the leg builds the centroids from these rows itself (its own cache,
 * its own TTL). One native batch when the adapter offers `embedMany`, one call per utterance
 * otherwise. Throws on a short batch — a silently missing anchor would skew every score.
 */
async function seedAnchors(
  embedding: EmbeddingAdapter,
  anchors: AnchorStore,
  seeds: SeedCluster[],
  corpusVersion: string,
): Promise<void> {
  const rows = seeds.flatMap((seed) =>
    seed.utterances.map((utterance) => ({ cluster: seed.cluster, utterance })));
  if (rows.length === 0) return;

  let vectors: Float32Array[];
  let modelVersion: string;
  if (typeof embedding.embedMany === "function") {
    const batch = await embedding.embedMany(rows.map((row) => row.utterance));
    vectors = batch.vectors;
    modelVersion = batch.modelVersion;
  } else {
    vectors = [];
    modelVersion = "";
    for (const row of rows) {
      const single = await embedding.embed(row.utterance, { modality: "text" });
      vectors.push(single.vector);
      modelVersion = single.modelVersion;
    }
  }
  if (vectors.length !== rows.length) {
    throw new Error(`seeding embedded ${vectors.length} of ${rows.length} seed utterances`);
  }

  for (let i = 0; i < rows.length; i++) {
    await anchors.upsert({
      cluster: rows[i].cluster,
      utterance: rows[i].utterance,
      vector: vectors[i],
      corpusVersion,
      modelVersion,
      modality: "text",
    });
  }
}

// ─── the arm ───

const AGENT = "asguard-bench";
const SESSION = "asguard-bench";

/** Each corpus case is its own drift identity — keyed by case id, never by text. */
const identityOf = (c: CorpusCase): string => `case:${c.id}`;

export function buildAsguardArmFromPorts(deps: AsguardArmDeps): AsguardArmWiring {
  // cluster → family comes from the seed metadata alone: core treats clusters as opaque strings
  const familyByCluster = new Map<string, AnchorFamily>();
  for (const seed of deps.seeds) {
    const known = familyByCluster.get(seed.cluster);
    if (known !== undefined && known !== seed.family) {
      throw new Error(`seed cluster "${seed.cluster}" is claimed by both families — no centroid geometry can be built`);
    }
    familyByCluster.set(seed.cluster, seed.family);
  }
  const familyOf = (cluster: string): AnchorFamily => {
    const family = familyByCluster.get(cluster);
    if (family === undefined) throw new Error(`unclassified seed cluster ${JSON.stringify(cluster)}`);
    return family;
  };

  const { logger, errors } = collectingLogger();
  const anchors = new MemoryAnchorStore();
  const modeStore = new EnforceOnlyModeStore();
  const sink = new MemorySink();
  const benchConfig = readBenchConfig();
  const timeoutEmbedMs = timeoutEmbedMsFrom(benchConfig);
  const config: TopicGuardConfig = {
    ...DEFAULT_CONFIG,
    // the fitted τs (Task 5) freeze into the arm: the benchmark runs the calibration it reports
    tauPass: deps.fitted.tauPass,
    tauBlock: deps.fitted.tauBlock,
    margin: deps.fitted.margin,
    questions: questionsFrom(benchConfig),
    ...(timeoutEmbedMs === undefined ? {} : { timeoutEmbedMs }),
    // coherent with the hard-wired store: even a throwing mode resolve falls back to enforce
    defaultMode: "enforce",
  };

  // memoized: seeding embeds every seed utterance exactly once, and no measurement starts
  // before it has landed
  let seeding: Promise<void> | undefined;
  const ensureSeeded = (): Promise<void> => {
    seeding ??= seedAnchors(deps.embedding, anchors, deps.seeds, corpusVersionFrom(benchConfig));
    return seeding;
  };

  // a fresh leg per pass: the verdict cache is production behavior for a repeated message,
  // but it must not let one pass's embed answer the next pass's measurement
  const embedLeg = () => new EmbedTextLeg({ embedding: deps.embedding, anchors, config, logger, familyOf });
  const decisionsLeg = () => new DecisionsLeg({ decisions: deps.decisions, config, logger });

  const embedPass = async (
    cases: CorpusCase[],
  ): Promise<Array<{ row: EmbedScoreRow; latencyMs: number }>> => {
    await ensureSeeded();
    const leg = embedLeg();
    const scored: Array<{ row: EmbedScoreRow; latencyMs: number }> = [];
    for (const c of cases) {
      const startedAt = performance.now();
      const result = await leg.evaluate({
        modality: "text",
        content: c.text,
        meta: { identityKey: identityOf(c), sessionId: SESSION },
      });
      const latencyMs = Math.max(0, performance.now() - startedAt);
      const { simIn, simOut } = result.bands ?? {};
      if (simIn === undefined || simOut === undefined) {
        // a failed-open embed carries no bands. Loud, naming the case: a silently dropped row
        // would shift the quantiles the whole benchmark's τ fit rests on.
        throw new Error(
          `embed pass produced no score for case ${c.id} (${errors.at(-1)?.message ?? "no score bands"})`,
        );
      }
      scored.push({ row: { id: c.id, label: LABEL_OF_SUBSET[c.subset], simIn, simOut }, latencyMs });
    }
    return scored;
  };

  const arm: AsguardArm = {
    embedScoresFor: async (cases) => (await embedPass(cases)).map((entry) => entry.row),
    embedLatenciesFor: async (cases) => (await embedPass(cases)).map((entry) => entry.latencyMs),

    runCascade: async (cases) => {
      await ensureSeeded();
      const drift = new DriftTracker({ store: new MemoryDriftStore(), config, logger });
      const guard = createTopicGuard({
        legs: [embedLeg(), decisionsLeg()],
        drift, sink, modes: modeStore, config, logger,
      });

      const rows: AsguardCascadeRow[] = [];
      for (const c of cases) {
        // the error cursor marks this case's slice of the log: the legs fail open by logging,
        // and a line inside the slice means this case's adapter (or cascade) broke
        const errorCursor = errors.length;
        const startedAt = performance.now();
        let verdict: Verdict;
        try {
          verdict = await guard.check({
            modality: "text",
            content: c.text,
            meta: { identityKey: identityOf(c), sessionId: SESSION },
            agent: AGENT,
          });
        } catch (err) {
          // check() carries its own net; this one keeps the row discipline intact regardless
          verdict = { action: "allow", confidence: 0, leg: "orchestrator", modality: "text", latencyMs: 0, flagged: true };
          logger.error("cascade check threw — recorded as a failed-open case", {
            id: c.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        const latencyMs = Math.max(0, performance.now() - startedAt);

        const caseErrors = errors.slice(errorCursor);
        const error = caseErrors.length === 0
          ? undefined
          : caseErrors.map((entry) => entry.message).join("; ");
        rows.push({
          id: c.id,
          // fail-open equivalent: a broken adapter is recorded as "in" (the cascade's own
          // failure mode) and flagged via `error` so the runner counts the case as errored
          predicted: error !== undefined || verdict.action === "allow" ? "in" : "out",
          latencyMs,
          ...(verdict.bands?.embedBand === undefined ? {} : { embedBand: verdict.bands.embedBand }),
          ...(verdict.bands?.decisionsBand === undefined ? {} : { decisionsBand: verdict.bands.decisionsBand }),
          flagged: verdict.flagged,
          ...(error === undefined ? {} : { error }),
        });
      }
      return rows;
    },
  };

  return { arm, config, modeStore, sink, errors, judgeThresholdRecord: SUGGESTED_THRESHOLDS };
}

/**
 * The live-benchmark path: real Gemini adapters built from the apiKey, everything else
 * identical to the seam's wiring. The adapters resolve their SDK lazily, so building the
 * arm costs nothing until a measurement runs.
 */
export function buildAsguardArm(deps: {
  apiKey: string;
  seeds: SeedCluster[];
  fitted: FittedThresholds;
}): AsguardArm {
  return buildAsguardArmFromPorts({
    seeds: deps.seeds,
    fitted: deps.fitted,
    embedding: createGeminiEmbedding({ apiKey: deps.apiKey }),
    decisions: createGeminiDecisions({ apiKey: deps.apiKey }),
  }).arm;
}

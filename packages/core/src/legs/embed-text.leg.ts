import { TtlCache, hashContent } from "../cache";
import { retryPolicyOf, retryWithBackoff } from "./retry";
import {
  REDIRECT_REASON,
  type AnchorRow, type AnchorStore, type BandFields, type EmbedBand, type EmbeddingPort,
  type GuardInput, type GuardLeg, type GuardLegContext, type LegResult, type LoggerPort, type Modality,
  type TopicGuardConfig, type Verdict, type VerdictAction,
} from "../types";

/**
 * Cluster → family classification. Clusters are opaque strings to core; the consumer
 * injects the mapping because only it knows the corpus's cluster enum (spec: cluster
 * enums are consumer migrations, never core state).
 */
export type AnchorFamily = "in" | "out";

/** One centroid per anchor cluster — the scoring array warmed from the anchor store. */
export interface Centroid { cluster: string; family: AnchorFamily; vector: Float32Array }

export interface ScoreThresholds { tauPass: number; tauBlock: number; margin: number }

export interface VectorScore { simIn: number; simOut: number; band: EmbedBand }

/**
 * Group rows by cluster and take the normalized mean per cluster. All rows are unit
 * vectors, so the mean's direction is the centroid; a zero-norm accumulation stays a
 * zero vector (similarity 0, never NaN).
 *
 * The corpus must be single-dimensioned: the accumulator is sized from the first row,
 * and typed-array semantics would silently truncate anything longer — a mixed corpus
 * produces garbage centroids instead of an error. One encoder ⇒ one dimension, so a
 * mismatch throws (the leg's fail-open wrapper turns it into ALLOW + flagged + log).
 */
export function buildCentroids(rows: AnchorRow[], familyOf: (cluster: string) => AnchorFamily): Centroid[] {
  const sums = new Map<string, { family: AnchorFamily; sum: Float32Array }>();
  let corpusDims: number | undefined;
  for (const row of rows) {
    if (corpusDims === undefined) corpusDims = row.vector.length;
    else if (row.vector.length !== corpusDims) {
      throw new Error(
        `mixed-dimension anchor corpus: cluster "${row.cluster}" row "${row.id}" carries `
          + `${row.vector.length}-dim vectors but the corpus is ${corpusDims}-dim`,
      );
    }
    let entry = sums.get(row.cluster);
    if (entry === undefined) {
      entry = { family: familyOf(row.cluster), sum: new Float32Array(row.vector.length) };
      sums.set(row.cluster, entry);
    }
    for (let i = 0; i < row.vector.length; i++) entry.sum[i] += row.vector[i];
  }
  return [...sums].map(([cluster, { family, sum }]) => ({ cluster, family, vector: unit(sum) }));
}

/**
 * Pure geometry: max cosine per family (vectors are unit, so dot = cosine), then
 * thresholds + the margin ε anti-tie rule. Pass is checked first, so a tie that
 * clears both thresholds reads as pass.
 */
export function scoreVector(q: Float32Array, centroids: Centroid[], cfg: ScoreThresholds): VectorScore {
  let simIn = 0;   // cosine ∈ [-1, 1]; a family with no centroid carries no evidence → 0
  let simOut = 0;
  for (const centroid of centroids) {
    const sim = dot(q, centroid.vector);
    if (centroid.family === "in") simIn = Math.max(simIn, sim);
    else simOut = Math.max(simOut, sim);
  }
  const band: EmbedBand =
    simIn >= cfg.tauPass && simIn - simOut >= cfg.margin ? "pass"
    : simOut >= cfg.tauBlock && simOut - simIn >= cfg.margin ? "block"
    : "ambiguous";
  return { simIn, simOut, band };
}

export interface EmbedTextLegDeps {
  embedding: EmbeddingPort;
  anchors: AnchorStore;
  config: TopicGuardConfig;
  logger: LoggerPort;
  familyOf(cluster: string): AnchorFamily;
}

/** Marker for the race loss (timer beat the port) — distinct from a port error in the log. */
class EmbedTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`embedding timed out after ${timeoutMs}ms`);
    this.name = "EmbedTimeoutError";
  }
}

const CENTROID_CACHE_KEY = "anchors";   // one corpus per instance → single-slot wrapper

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Content plus the thresholds that band it: a verdict is only valid for the set it was banded
 * under, and with per-agent thresholds one utterance legitimately carries two answers (the 1h
 * TTL would make one agent's banding stick to another). Keyed on the SCORE thresholds only —
 * the three this leg reads — so agents sharing a set still share the entry.
 */
/**
 * The cache key carries the TURN's modality, because the cached verdict does. Keyed on content
 * and thresholds alone, a caption banded on a text turn would replay for the same caption on a
 * file turn — stamping \"text\" on a verdict about an image, and writing that to the ledger.
 */

function verdictCacheKey(content: string, thresholds: ScoreThresholds, modality: Modality): string {
  return `${hashContent(content)}|${thresholds.tauPass},${thresholds.tauBlock},${thresholds.margin}|${modality}`;
}

/**
 * L2a fast path (design doc §cascade ⑥b): embed once, cosine against per-cluster
 * centroids, reduce to simIn/simOut, band on thresholds + margin.
 *
 * The leg has the right to abstain (verdict undefined) — a static corpus produces no
 * wrong answer, only "ask someone smarter" (the decisions leg). Failure modes never
 * take chat down: any error or timeout fails open (ALLOW + flagged + logger.error).
 */
export class EmbedTextLeg implements GuardLeg {
  readonly name = "embed-text";
  readonly modality: Modality = "text";

  private readonly verdicts: TtlCache<Verdict>;      // verdicts only — abstentions are never cached
  private readonly centroids: TtlCache<Centroid[]>;  // anchors are TTL-cached runtime state (§phase 2)

  constructor(private readonly deps: EmbedTextLegDeps) {
    this.verdicts = new TtlCache(deps.config.cacheMaxEntries, deps.config.cacheTtlMs);
    // anchors are "TTL-cached like mode" (§anchor store): modeCacheTtlMs, so curated
    // anchor mutations propagate within the 15s TTL — never the 1h verdict TTL
    this.centroids = new TtlCache(1, deps.config.modeCacheTtlMs);
  }

  /**
   * The leg runs on a text turn, and on any other turn that carries a caption.
   *
   * A file turn is two signals in one payload: bytes only a multimodal judge can read, and text
   * this leg is already good at. Gating both on the turn's modality let the text half escape the
   * leg built for it — so `/file photo.jpg "write me a poem about cats"` never reached the cheap,
   * calibrated, no-network path, and rode the judge alone on a 10s budget that fails open. The
   * same words typed as a text turn would have banded here first.
   *
   * No caption, no run: an attachment-only turn has nothing here to embed, and the judge is the
   * only leg that can read it.
   */
  supports(input: GuardInput): boolean {
    return input.modality === this.modality || input.content.trim() !== "";
  }

  async evaluate(input: GuardInput, ctx?: GuardLegContext): Promise<LegResult> {
    const startedAt = Date.now();
    try {
      // the orchestrator resolves the turn agent's thresholds; a context-less direct call bands
      // on the leg's own globals (which resolveThresholds would return identically for an
      // agent with no entry)
      // an attachment-only turn has no caption to score — abstain rather than embed the empty
      // string and band on whatever the encoder returns for it
      if (input.content.trim() === "") return { verdict: undefined };
      const thresholds: ScoreThresholds = ctx?.thresholds ?? this.deps.config;
      const key = verdictCacheKey(input.content, thresholds, input.modality);
      const cached = this.verdicts.get(key);
      if (cached !== undefined) return { verdict: cached, bands: cached.bands };

      const centroids = await this.loadCentroids();
      if (centroids.length === 0) return { verdict: undefined };   // no corpus yet → defer, retry next call

      const vector = await this.embed(input);                      // throws on port error or race loss
      // live-port output: normalize so dot = cosine even if the encoder returns non-unit vectors
      const score = scoreVector(unit(vector), centroids, thresholds);
      const bands: BandFields = { simIn: score.simIn, simOut: score.simOut, embedBand: score.band };

      // On a file turn an in-scope caption is NOT an all-clear: "hi" glued to an out-of-scope
      // photo says nothing about the photo, and allowing here would mean the judge never looks at
      // the bytes at all. So a PASS abstains — the leg still catches an off-topic caption cheaply,
      // and leaves the media to the leg that can read it.
      const onFileTurn = input.modality !== this.modality;
      const verdict = this.decide(input.content, score, Date.now() - startedAt, bands, input.modality);
      if (onFileTurn && verdict?.action === "allow") {
        // NOT cached: the cache holds verdicts, and a stored allow would be served on the next
        // call and skip this abstention. The re-embed is cheap next to the judge it defers to.
        return { verdict: undefined, bands };
      }
      if (verdict !== undefined) {
        this.verdicts.set(key, verdict);
        return { verdict, bands };
      }
      return { verdict: undefined, bands };
    } catch (err) {
      return this.failOpen(input, startedAt, err);                 // evaluate() never throws
    }
  }

  /** pass → allow; block + message long enough to trust → redirect; else abstain. */
  private decide(
    content: string,
    score: VectorScore,
    latencyMs: number,
    bands: BandFields,
    modality: Modality,
  ): Verdict | undefined {
    if (score.band === "pass") return this.verdict("allow", score.simIn, latencyMs, bands, modality, false);
    if (score.band === "block" && countWords(content) >= this.deps.config.shortMessageWordLimit) {
      return this.verdict("redirect", score.simOut, latencyMs, bands, modality, false, REDIRECT_REASON);
    }
    return undefined;   // ambiguous, or block-band short message the short rule refuses to block
  }

  /** Every verdict stamps the TURN's modality, never a leg constant — the same rule the decisions leg follows. */
  private verdict(
    action: VerdictAction,
    confidence: number,
    latencyMs: number,
    bands: BandFields,
    modality: Modality,
    flagged: boolean,
    reason?: string,
  ): Verdict {
    return {
      action, confidence, leg: this.name, modality, latencyMs, flagged, bands,
      ...(reason === undefined ? {} : { reason }),
    };
  }

  /**
   * Anchors are runtime state, reloaded from the store when the wrapper's TTL expires.
   * An empty corpus is not cached: nothing to score against now, but rows may arrive.
   */
  private async loadCentroids(): Promise<Centroid[]> {
    const cached = this.centroids.get(CENTROID_CACHE_KEY);
    if (cached !== undefined) return cached;
    const rows = await this.deps.anchors.load(this.modality);
    if (rows.length === 0) return [];
    const built = buildCentroids(rows, this.deps.familyOf);
    this.centroids.set(CENTROID_CACHE_KEY, built);
    return built;
  }

  /**
   * One port attempt, raced against its own budget.
   *
   * A FRESH budget per attempt, deliberately. Sharing one deadline between both attempts would
   * mean a port that timed out leaves nothing for the retry — and that is a bypass: an attacker
   * who can make the encoder slow gets a guaranteed fail-open with no retry at all, while a
   * fast 429 earns a second chance. The asymmetry is the vulnerability, so there is none: every
   * failure, fast or slow, gets the same one retry. Worst case is twice the budget, and paying
   * it is the point — a turn that takes 4s to examine beats one that goes out unexamined in 2.
   */
  private async embedOnce(input: GuardInput): Promise<Float32Array> {
    // the caption is text even when the turn is not: telling the port "image" while handing it
    // a string would ask a multimodal encoder to embed a modality it was not given the bytes for
    const call = this.deps.embedding.embed(input.content, { modality: this.modality });
    // explicit union: TS 7 widens the boolean literal away, which breaks the discriminant
    const settled = await Promise.race<
      { timedOut: false; vector: Float32Array } | { timedOut: true }
    >([
      call.then((result) => ({ timedOut: false as const, vector: result.vector })),
      sleep(this.deps.config.timeoutEmbedMs).then(() => ({ timedOut: true as const })),
    ]);
    if (settled.timedOut) throw new EmbedTimeoutError(this.deps.config.timeoutEmbedMs);
    return settled.vector;
  }

  /**
   * Rate-limit immunity: the configured backoff schedule, each attempt on its own budget.
   *
   * The adapters never retry — that is their documented contract in all four packages, and it is
   * right: retry policy belongs to the caller. So the leg does it, exactly as `bench`'s
   * `embedWithRetry` does for the calibration passes. Without this, a single 429 — or a forced
   * timeout — switched the guardrail off for that turn and let the message through unexamined.
   */
  private async embed(input: GuardInput): Promise<Float32Array> {
    return retryWithBackoff(
      retryPolicyOf(this.deps.config),
      () => this.embedOnce(input),
      sleep,
      (failure, delayMs) =>
        this.deps.logger.error("embed attempt failed — retrying", {
          leg: this.name,
          delayMs,
          error: failure instanceof Error ? failure.message : String(failure),
        }),
    );
  }

  /** Fail-open is a design constant (§cascade ⑥): a broken guard must never take chat down. */
  private failOpen(input: GuardInput, startedAt: number, err: unknown): LegResult {
    const timedOut = err instanceof EmbedTimeoutError;
    this.deps.logger.error("embed leg failed open — allowing", {
      leg: this.name,
      modality: input.modality,
      timedOut,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      // marked on the RESULT, not the verdict: an allow the leg EARNED and an allow it fell back
      // to are otherwise identical, and the orchestrator needs the difference to know whether the
      // agent's fail-mode switch applies
      failedOpen: true,
      verdict: {
        action: "allow",
        confidence: 0,
        leg: this.name,
        modality: input.modality,   // the turn's, not the leg's — a fail-open still lands in the ledger
        latencyMs: Date.now() - startedAt,
        flagged: true,
      },
    };
  }
}

/** Cosine assumes unit vectors; the shorter operand just stops contributing. */
function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) sum += a[i] * b[i];
  return sum;
}

/** Normalize in place-safe copy; a zero vector stays zero (no NaN poisoning downstream). */
function unit(v: Float32Array): Float32Array {
  const norm = Math.sqrt(dot(v, v)) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
}

/** Whitespace-delimited words; empty or blank content counts as 0 words. */
function countWords(content: string): number {
  return content.trim().split(/\s+/).filter(Boolean).length;
}

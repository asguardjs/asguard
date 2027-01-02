import {
  REDIRECT_REASON,
  type BandFields, type DecisionAnswer, type DecisionBand, type DecisionPort,
  type GuardInput, type GuardLeg, type GuardLegContext, type LegResult, type LoggerPort, type Modality,
  type ThresholdOverrides, type TopicGuardConfig, type Verdict, type VerdictAction,
} from "../types";
import { retryPolicyOf, retryWithBackoff } from "./retry";

/** The five thresholds a context (or the deps' globals) always carries in full. */
type ResolvedThresholds = Required<ThresholdOverrides>;

/**
 * Greeting carve-out threshold (spec §cascade ⑥c: "p ≥ 0.8 or greeting ──▶ ALLOW"). No
 * TopicGuardConfig field exists for it (16 fields, fixed), so the brief's literal 0.8 is a constant.
 */
const GREETING_ALLOW = 0.8;

export interface DecisionsLegDeps {
  decisions: DecisionPort;
  config: TopicGuardConfig;
  logger: LoggerPort;
  /** Modalities this leg evaluates; default ["text"] — v1 behavior byte-identical. */
  modalities?: readonly Modality[];
}

/** Marker for the race loss (timer beat the port) — distinct from a port error in the log. */
class DecisionTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`decisions timed out after ${timeoutMs}ms`);
    this.name = "DecisionTimeoutError";
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The Q1 band rule, shared with the judge-pair twin: thresholds on p only. `>=`/`<=` are
 * inclusive, so a p sitting exactly on a threshold bands with the confident side.
 */
export function bandOf(p: number, t: { llmAllow: number; llmBlock: number }): DecisionBand {
  return p >= t.llmAllow ? "allow"
    : p <= t.llmBlock ? "redirect"
    : "abstain";
}

/**
 * L2b judge leg (design doc §cascade ⑥c): ONE port call per evaluate — the message plus the last
 * `config.contextTurns` turns, scored against the consumer's three yes/no questions (Q1 in-scope,
 * Q2 greeting, Q3 extraction).
 *
 * Calibration: Q1 ≥ llmAllow → allow; a greeting (Q2 ≥ 0.8) is allowed even with a low Q1 — the
 * funnel never redirects benign small talk; Q1 ≤ llmBlock → redirect; the middle band abstains.
 * Q3 is never read here: extraction is a signal for other layers, not this verdict.
 *
 * The calibrated band (`bands.decisionsBand`) is derived from the thresholds alone, so it reads as
 * the raw Q1 band even when the carve-out flips the action.
 *
 * Escalation is context-dependent, so nothing here is ever cached. Failure modes never take chat
 * down: any error, timeout, or malformed response fails open (ALLOW + flagged + logger.error).
 *
 * Modalities are a deps option (default `["text"]`, which is v1 unchanged): `supports()` routes on
 * the stored list, and every verdict stamps the TURN's modality — never a leg constant.
 */
export class DecisionsLeg implements GuardLeg {
  readonly name = "decisions";
  // the GuardLeg interface constant, NOT the route table: routing reads `supports()`, which reads `this.modalities`
  readonly modality: Modality = "text";
  /** Normalized once — `deps.modalities` or the v1 default — and the only thing routing reads. */
  private readonly modalities: readonly Modality[];

  constructor(private readonly deps: DecisionsLegDeps) {
    this.modalities = deps.modalities ?? ["text"];
  }

  supports(input: GuardInput): boolean {
    return this.modalities.includes(input.modality);
  }

  async evaluate(input: GuardInput, ctx?: GuardLegContext): Promise<LegResult> {
    const startedAt = Date.now();
    try {
      // the orchestrator resolves the turn agent's thresholds; a context-less direct call bands
      // on the leg's own globals
      const thresholds: ResolvedThresholds = ctx?.thresholds ?? this.deps.config;
      const answers = await this.ask(input);
      const p = answers[0]?.p;
      if (p === undefined) {
        // a response without Q1 is a broken port, not a calibrated 0 → fail-open below
        throw new Error(`decisions port returned no in-scope answer (${answers.length} answers)`);
      }
      const bands = this.bands(p, thresholds);
      return {
        verdict: this.decide(p, answers[1]?.p ?? 0, Date.now() - startedAt, bands, thresholds, input.modality),
        bands,
      };
    } catch (err) {
      return this.failOpen(input, startedAt, err);                 // evaluate() never throws
    }
  }

  /** Thresholds on p only — the greeting carve-out changes the action, never the band. */
  private bands(p: number, thresholds: ResolvedThresholds): BandFields {
    return { decisionsP: p, decisionsBand: bandOf(p, thresholds) };
  }

  /** Q1 confident, or a greeting (which outranks a low Q1); confident out-of-scope redirects; else abstain. */
  private decide(
    p: number,
    greetingP: number,
    latencyMs: number,
    bands: BandFields,
    thresholds: ResolvedThresholds,
    modality: Modality,
  ): Verdict | undefined {
    if (p >= thresholds.llmAllow || greetingP >= GREETING_ALLOW) {
      // confidence reports the in-scope probability so the verdict and bands.decisionsP agree
      return this.verdict("allow", p, latencyMs, bands, false, modality);
    }
    if (p <= thresholds.llmBlock) {
      return this.verdict("redirect", 1 - p, latencyMs, bands, false, modality, REDIRECT_REASON);
    }
    return undefined;   // middle band — abstain and let the orchestrator decide
  }

  private verdict(
    action: VerdictAction,
    confidence: number,
    latencyMs: number,
    bands: BandFields,
    flagged: boolean,
    modality: Modality,
    reason?: string,
  ): Verdict {
    return {
      action, confidence, leg: this.name, modality, latencyMs, flagged, bands,
      ...(reason === undefined ? {} : { reason }),
    };
  }

  /**
   * ONE call per evaluate: slice the context to the last `config.contextTurns` turns (oldest first
   * preserved) and pass the consumer's questions array by reference — never copied, never mutated.
   */
  private async ask(input: GuardInput): Promise<DecisionAnswer[]> {
    const turns = input.contextTurns;
    const maxTurns = this.deps.config.contextTurns;
    const escalated: GuardInput = {
      ...input,
      // a configured 0 must mean "no context": slice(-0) === slice(0) would hand the judge
      // the WHOLE history instead of none of it — hence the explicit empty-list branch
      contextTurns:
        turns === undefined ? undefined
        : maxTurns <= 0 ? []
        : turns.slice(-maxTurns),
    };
    // the budget rides the payload: a file turn's judge round-trip (upload + prefill) is
    // seconds, so the text budget would fail-open every real multimodal turn
    const budget = input.attachments?.length
      ? (this.deps.config.timeoutDecisionsFileMs ?? 10_000)
      : this.deps.config.timeoutDecisionsMs;
    return retryWithBackoff(
      retryPolicyOf(this.deps.config),
      () => this.askOnce(escalated, budget),
      sleep,
      (failure, delayMs) =>
        this.deps.logger.error("decisions attempt failed — retrying", {
          leg: this.name,
          budgetMs: budget,
          delayMs,
          error: failure instanceof Error ? failure.message : String(failure),
        }),
    );
  }

  /**
   * One port attempt, raced against its own budget.
   *
   * A FRESH budget per attempt, deliberately. Sharing one deadline would mean a timed-out port
   * leaves nothing for the retry — a bypass, since an attacker who can make the judge slow would
   * get a guaranteed fail-open while a fast 429 earned a second chance. Every failure gets the
   * same one retry; the worst case is twice the budget, and paying it is the point.
   */
  private async askOnce(input: GuardInput, budgetMs: number): Promise<DecisionAnswer[]> {
    const call = this.deps.decisions.ask(input, this.deps.config.questions);
    // explicit union: TS 7 widens the boolean literal away, which breaks the discriminant
    const settled = await Promise.race<
      { timedOut: false; answers: DecisionAnswer[] } | { timedOut: true }
    >([
      call.then((answers) => ({ timedOut: false as const, answers })),
      sleep(budgetMs).then(() => ({ timedOut: true as const })),
    ]);
    if (settled.timedOut) throw new DecisionTimeoutError(budgetMs);
    return settled.answers;
  }

  /** Fail-open is a design constant (§cascade ⑥): a broken guard must never take chat down. */
  private failOpen(input: GuardInput, startedAt: number, err: unknown): LegResult {
    const timedOut = err instanceof DecisionTimeoutError;
    this.deps.logger.error("decisions leg failed open — allowing", {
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
        modality: input.modality,
        latencyMs: Date.now() - startedAt,
        flagged: true,
      },
    };
  }
}

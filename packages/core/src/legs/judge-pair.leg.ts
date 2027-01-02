import { hashContent } from "../cache";
import { bandOf } from "./decisions.leg";
import {
  type DecisionAnswer, type DecisionPort, type GuardInput, type GuardLeg,
  type GuardLegContext, type LegResult, type LoggerPort, type Modality, type TopicGuardConfig,
} from "../types";

export interface JudgePairLegDeps {
  decisions: DecisionPort;
  config: TopicGuardConfig;
  logger: LoggerPort;
  /** Modalities this twin pairs; default ["text"] — v1 behavior byte-identical. */
  modalities?: readonly Modality[];
  /** 0..1, default 1. Deterministic: fraction = parseInt(hashContent(`${identityKey}:${content}`).slice(0,12),16)/281474976710655; pair when fraction < rate. */
  samplingRate?: number;
}

/** Marker for the race loss (timer beat the port) — distinct from a port error in the log. */
class JudgePairTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`judge pair timed out after ${timeoutMs}ms`);
    this.name = "JudgePairTimeoutError";
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 2^48 − 1: `hashContent` is hex, so its first 12 characters span exactly [0, this] — the divisor
 * that turns the slice into a uniform fraction over [0, 1].
 */
const SAMPLING_SCALE = 281474976710655;

/**
 * The v2 twin (design doc §paired verdicts): the SAME escalation shape as DecisionsLeg — one port
 * call per evaluate, same context slicing, same timeout race, same threshold resolution — running
 * the v2 judge BESIDE the deciding v1 cascade. It bands the raw Q1 probability into
 * `bands.v2P`/`v2Band`; the ledger stores the pair so a later fit can calibrate the v2 line
 * against v1's outcomes.
 *
 * Every return is verdict-less by construction — a twin verdict would decide the turn twice. A
 * skipped sample or a dropped pair (port error, timeout, malformed response) leaves bands ABSENT,
 * never zero: absence is what tells the fit "no evidence here", and a fake 0 would poison it.
 *
 * Sampling is a deterministic hash fraction over `${identityKey}:${content}`, never Math.random —
 * replaying a turn must pair it again, or the paired corpus would not reproduce.
 *
 * Modalities are a deps option (default `["text"]`, v1 unchanged): a file turn that `supports()`
 * admits pairs exactly like a text turn, handing the port the attachments untouched and returning
 * the same verdict-less, label-less row.
 */
export class JudgePairLeg implements GuardLeg {
  readonly name = "judge-pair";
  // the GuardLeg interface constant, NOT the route table: routing reads `supports()`, which reads `this.modalities`
  readonly modality: Modality = "text";
  /** Normalized once — `deps.modalities` or the v1 default — and the only thing routing reads. */
  private readonly modalities: readonly Modality[];

  constructor(private readonly deps: JudgePairLegDeps) {
    this.modalities = deps.modalities ?? ["text"];
  }

  supports(input: GuardInput): boolean {
    return this.modalities.includes(input.modality);
  }

  async evaluate(input: GuardInput, ctx?: GuardLegContext): Promise<LegResult> {
    try {
      if (!this.sampled(input)) return { verdict: undefined, bands: undefined };
      // the orchestrator resolves the turn agent's thresholds; a context-less direct call bands
      // on the leg's own globals — llmAllow/llmBlock only, exactly like DecisionsLeg
      const thresholds = ctx?.thresholds ?? this.deps.config;
      const answers = await this.ask(input);
      const p = answers[0]?.p;
      if (p === undefined) {
        // a response without Q1 is a broken port, not a calibrated 0 → drop the pair (below)
        throw new Error(`judge pair port returned no in-scope answer (${answers.length} answers)`);
      }
      return { verdict: undefined, bands: { v2P: p, v2Band: bandOf(p, thresholds) } };
    } catch (err) {
      return this.dropPair(input, err);                            // evaluate() never throws
    }
  }

  /**
   * The deterministic gate: a rate ≥ 1 always pairs (even the 1-in-2^48 all-ones hash), ≤ 0
   * never, and in between the documented hash fraction decides.
   */
  private sampled(input: GuardInput): boolean {
    const rate = this.deps.samplingRate ?? 1;
    if (rate >= 1) return true;
    if (rate <= 0) return false;
    const fraction =
      parseInt(hashContent(`${input.meta.identityKey}:${input.content}`).slice(0, 12), 16) / SAMPLING_SCALE;
    return fraction < rate;
  }

  /**
   * ONE call per evaluate, identical to DecisionsLeg.ask: slice the context to the last
   * `config.contextTurns` turns (oldest first preserved) and pass the consumer's questions array
   * by reference — never copied, never mutated.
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
    const call = this.deps.decisions.ask(escalated, this.deps.config.questions);
    // explicit union: TS 7 widens the boolean literal away, which breaks the discriminant
    const settled = await Promise.race<
      { timedOut: false; answers: DecisionAnswer[] } | { timedOut: true }
    >([
      call.then((answers) => ({ timedOut: false as const, answers })),
      sleep(budget).then(() => ({ timedOut: true as const })),
    ]);
    if (settled.timedOut) throw new JudgePairTimeoutError(budget);
    return settled.answers;
  }

  /** The twin is telemetry: a dropped pair is invisible to the cascade — no verdict, no bands. */
  private dropPair(input: GuardInput, err: unknown): LegResult {
    const timedOut = err instanceof JudgePairTimeoutError;
    this.deps.logger.error("judge pair failed open — dropping the pair", {
      leg: this.name,
      modality: input.modality,
      timedOut,
      error: err instanceof Error ? err.message : String(err),
    });
    return { verdict: undefined, bands: undefined };
  }
}

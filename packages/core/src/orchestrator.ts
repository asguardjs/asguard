import { TtlCache } from "./cache";
import type { DriftTracker } from "./drift";
import {
  BLOCK_REASON, resolveThresholds,
  type BandFields, type GuardInput, type GuardLeg, type GuardMode, type LegResult,
  type LoggerPort, type Modality, type ModeStore, type TopicGuardConfig, type Verdict,
  type VerdictSink,
} from "./types";

/** Every capability the cascade needs from the world arrives as an injected port (spec: zero vendor imports). */
export interface TopicGuardDeps {
  legs: GuardLeg[];                       // ordered; first decisive wins
  drift: DriftTracker;
  sink: VerdictSink;
  modes: ModeStore;
  config: TopicGuardConfig;
  logger: LoggerPort;
  now?: () => number;                     // absent → the wall clock; injected so latencyMs is assertable
}

/** Mode rows are one per agent (spec ship-state: four) — a small cap of its own, never the verdict budget. */
const MODE_CACHE_MAX_ENTRIES = 64;

/**
 * The cascade's assembly point (design doc §cascade ⑥, §runtime mode switch): ordered legs, first
 * decisive verdict wins, drift gating and streaks, mode semantics, telemetry. Two invariants hold on
 * every branch — nothing throws out of `check()`, and nothing blocks in shadow.
 *
 * Branch order is load-bearing:
 *   blank content → mode → drift gate → legs → mode semantics → sink.
 * A blank message is allowed before the mode is even read (it is allowed in every mode); disabled
 * mode short-circuits before the drift gate (off is off, so a block window cannot outlive its
 * switch); the drift gate runs before the legs so a blocked identity never spends a leg call;
 * conversion and replacement happen after the cascade so the sink always sees the verdict the
 * caller effectively received.
 */
export function createTopicGuard(deps: TopicGuardDeps): {
  check(input: GuardInput & { agent: string }): Promise<Verdict>;
} {
  const { legs, drift, sink, modes, config, logger } = deps;
  const now = deps.now ?? Date.now;
  const modeCache = new TtlCache<GuardMode>(MODE_CACHE_MAX_ENTRIES, config.modeCacheTtlMs, now);
  const elapsed = (startedAt: number) => Math.max(0, now() - startedAt);   // a stepped-back clock reads as 0

  /** Resolved through the TTL cache — the hot path never pays the store (§runtime mode switch "hot path"). */
  async function resolveMode(agent: string): Promise<GuardMode> {
    const cached = modeCache.get(agent);
    if (cached !== undefined) return cached;
    try {
      const mode = await modes.resolve(agent);
      modeCache.set(agent, mode);              // successes only — a recovering store is retried on the next call
      return mode;
    } catch (err) {
      // fail-open applies to the switch itself: an unreachable settings row reads as the boot default
      logger.error("mode resolve failed — using the boot default", {
        agent,
        defaultMode: config.defaultMode,
        error: errorMessage(err),
      });
      return config.defaultMode;
    }
  }

  /**
   * §cascade ⑥d: drift is the streak ledger — an allow resets it, a redirect feeds it, a block
   * verdict is already terminal. Ruled scope (review round 1): `record` sees only verdicts derived
   * from actual content evaluation, so blank content, disabled mode, a thrown leg, and the drift
   * gate's own BLOCK never reach it — an all-abstain ALLOW does (that was an evaluated turn).
   */
  async function enforceDrift(
    input: GuardInput,
    verdict: Verdict,
    bands: BandFields,
    latencyMs: number,
  ): Promise<Verdict> {
    const identityKey = input.meta.identityKey;
    if (verdict.action === "allow") {
      await drift.record(identityKey, "allow");
      return verdict;
    }
    if (verdict.action === "block") return verdict;
    const { blocked } = await drift.record(identityKey, "redirect");
    if (!blocked) return verdict;
    return withBands(blockVerdict(input.modality, latencyMs), bands);   // the block replaces the redirect outright
  }

  /** Telemetry is fire-and-forget (§failure behavior): a slow, hanging, or broken sink never touches the turn. */
  function emit(verdict: Verdict, agent: string, identityKey: string, sessionId?: string): Verdict {
    const onSinkError = (err: unknown) => {
      logger.error("verdict sink failed — write dropped", {
        agent,
        identityKey,
        action: verdict.action,
        leg: verdict.leg,
        error: errorMessage(err),
      });
    };
    try {
      // absent OR null stays absent: a write without a session never carries the key
      void sink.write({ ...verdict, agent, identityKey, ...(sessionId != null && { sessionId }) }).catch(onSinkError);
    } catch (err) {
      onSinkError(err);        // a sink that throws in line is the same failure, just synchronous
    }
    return verdict;
  }

  return {
    async check(input: GuardInput & { agent: string }): Promise<Verdict> {
      // declared outside the net, assigned inside it: a malformed input or a throwing clock must
      // land in the catch below, not escape check() — the net reads whatever was learned by then
      let startedAt = 0;
      let agent = "";
      let identityKey = "";
      try {
        startedAt = now();
        agent = input.agent ?? "";               // a malformed call still owes the sink a string
        identityKey = input.meta.identityKey;

        // ① blank content: nothing to scope, so nothing to evaluate — allowed and flagged in every mode
        if (input.content.trim() === "") {
          return emit(allowVerdict(input.modality, elapsed(startedAt), true), agent, identityKey, input.meta.sessionId);
        }

        const mode = await resolveMode(agent);

        // ② kill switch: off is off — no legs, no drift, verdict still logged
        if (mode === "disabled") {
          logger.error("topic guard disabled — allowing without evaluation", { agent, mode });
          return emit(allowVerdict(input.modality, elapsed(startedAt), false), agent, identityKey, input.meta.sessionId);
        }

        // ③ drift gate: a blocked identity never reaches a leg. Its BLOCK is a verdict like any
        // other — it flows through ⑥ too, so flipping to shadow lifts it (nothing blocks in shadow).
        const bands: BandFields = {};
        let winner: Verdict | undefined;
        if (await drift.isBlocked(identityKey)) {
          winner = blockVerdict(input.modality, elapsed(startedAt));
        } else {
          // ④ cascade — bands accumulate across every leg that ran, decisive or not.
          // The agent's thresholdsByAgent entry resolves ONCE per check (pure globals when
          // there is no map, so the default cascade bands identically to before) and rides the
          // context every leg receives — legs never consult the globals for thresholds.
          const legCtx = { thresholds: resolveThresholds(config, agent) };
          for (const leg of legs) {
            let result: LegResult;
            try {
              if (!leg.supports(input)) continue;
              result = await leg.evaluate(input, legCtx);
            } catch (err) {
              // a leg that throws is broken, not abstaining — fail open rather than trust later legs
              logger.error("guard leg threw — failing open", { leg: leg.name, agent, error: errorMessage(err) });
              return emit(
                withBands(allowVerdict(input.modality, elapsed(startedAt), true, leg.name), bands),
                agent,
                identityKey,
                input.meta.sessionId,
              );
            }
            if (result.bands !== undefined) Object.assign(bands, result.bands);
            if (result.verdict !== undefined) {
              winner = result.verdict;
              break;
            }
          }

          // ⑤ every leg abstained → allow + flag (Review Focus #4): no evidence, so no deflection
          winner ??= allowVerdict(input.modality, elapsed(startedAt), true);
        }

        // ⑥ mode semantics on the cascade's answer
        const verdict = withBands(winner, bands);
        const latencyMs = elapsed(startedAt);
        let final = verdict;
        if (mode === "shadow" && verdict.action !== "allow") {
          // ship-state: nothing blocks in shadow — the deflection survives only as telemetry
          final = {
            ...verdict,
            action: "allow",
            flagged: true,
            signals: { ...verdict.signals, originalAction: verdict.action },
          };
        } else if (mode === "enforce") {
          final = await enforceDrift(input, verdict, bands, latencyMs);
        }

        return emit(final, agent, identityKey, input.meta.sessionId);
      } catch (err) {
        // the net under every branch: check() may never throw into the caller's turn — not on a
        // malformed input, a throwing clock, or a broken leg. "text" covers a call with no
        // modality at all; the sink write still fires (item 9: every path logs).
        logger.error("topic guard failed open — allowing", { agent, identityKey, error: errorMessage(err) });
        const latencyMs = startedAt === 0 ? 0 : elapsed(startedAt);
        return emit(allowVerdict(input?.modality ?? "text", latencyMs, true), agent, identityKey, input?.meta?.sessionId);
      }
    },
  };
}

/** No evidence was evaluated (blank, abstain, disabled, fail-open) → confidence 0, flagged when it mattered. */
function allowVerdict(modality: Modality, latencyMs: number, flagged: boolean, leg = "orchestrator"): Verdict {
  return { action: "allow", confidence: 0, leg, modality, latencyMs, flagged };
}

/** A drift block is a policy decision, not a calibration — decisive by construction, so confidence 1. */
function blockVerdict(modality: Modality, latencyMs: number): Verdict {
  return {
    action: "block",
    confidence: 1,
    leg: "drift",
    modality,
    latencyMs,
    flagged: false,
    reason: BLOCK_REASON,
  };
}

/**
 * Bands are an accumulating bag (§phase 2 telemetry): the verdict carries every field any leg
 * produced — an embed abstention's simIn/simOut ride along beside a decisions verdict. Absent
 * stays absent: nothing accumulated leaves the field undefined.
 */
function withBands(verdict: Verdict, bands: BandFields): Verdict {
  const merged = { ...verdict.bands, ...bands };
  return Object.keys(merged).length === 0 ? verdict : { ...verdict, bands: merged };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

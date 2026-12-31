import { TtlCache } from "./cache";
import type { DriftTracker } from "./drift";
import {
  BLOCK_REASON, MODEL_UNAVAILABLE_REASON, resolveThresholds,
  type BandFields, type FailMode, type FailModeStore, type GuardInput, type GuardLeg, type GuardMode,
  type LegResult, type LoggerPort, type Modality, type ModeStore, type StoredBands,
  type ThresholdOverrides, type ThresholdStore, type TopicGuardConfig, type Verdict,
  type VerdictSink,
} from "./types";

/** Every capability the cascade needs from the world arrives as an injected port (spec: zero vendor imports). */
export interface TopicGuardDeps {
  legs: GuardLeg[];                       // ordered; first decisive wins
  drift: DriftTracker;
  sink: VerdictSink;
  modes: ModeStore;
  /** Per-agent judge-band rows (the thresholds API). Absent → the cascade bands on config
   *  alone, exactly as before: no store read, no cache entry, no `resolve` call. */
  thresholds?: ThresholdStore;
  /** The per-agent fail-mode switch. Absent → fail-open always, exactly as before. */
  failModes?: FailModeStore;
  config: TopicGuardConfig;
  logger: LoggerPort;
  now?: () => number;                     // absent → the wall clock; injected so latencyMs is assertable
}

/** Mode rows are one per agent (spec ship-state: four) — a small cap of its own, never the verdict budget. */
const MODE_CACHE_MAX_ENTRIES = 64;

/** Threshold rows are one per agent too — the same cap, on its own window (`thresholdCacheTtlMs`). */
const THRESHOLD_CACHE_MAX_ENTRIES = 64;

/**
 * The cascade's assembly point (design doc §cascade ⑥, §runtime mode switch): ordered legs, first
 * decisive verdict wins, drift gating and streaks, mode semantics, telemetry. Two invariants hold on
 * every branch — nothing throws out of `check()`, and nothing blocks in shadow.
 *
 * Branch order is load-bearing:
 *   empty turn → mode → drift gate → legs → mode semantics → sink.
 * An empty turn — no text AND no attachments — is allowed before the mode is even read (it is
 * allowed in every mode); disabled mode short-circuits before the drift gate (off is off, so a
 * block window cannot outlive its switch); the drift gate runs before the legs so a blocked
 * identity never spends a leg call; conversion and replacement happen after the cascade so the
 * sink always sees the verdict the caller effectively received.
 *
 * A wired `ThresholdStore` rides in front of the legs' thresholds (the thresholds API): its
 * per-agent row overlays llmAllow/llmBlock onto the config resolution through an LRU cache, and
 * `refreshThresholds` is the invalidation a same-process set calls — its bands land on the very
 * next check, not on the cache window's expiry.
 */
export function createTopicGuard(deps: TopicGuardDeps): {
  check(input: GuardInput & { agent: string }): Promise<Verdict>;
  refreshThresholds(agent?: string): void;
} {
  const { legs, drift, sink, modes, thresholds, config, logger } = deps;
  const now = deps.now ?? Date.now;
  const failModes = deps.failModes;
  const modeCache = new TtlCache<GuardMode>(MODE_CACHE_MAX_ENTRIES, config.modeCacheTtlMs, now);
  const thresholdCache = new TtlCache<StoredBands | null>(
    THRESHOLD_CACHE_MAX_ENTRIES,
    config.thresholdCacheTtlMs ?? 120_000,   // the dedicated two-minute window, not modeCacheTtlMs
    now,
  );
  const elapsed = (startedAt: number) => Math.max(0, now() - startedAt);   // a stepped-back clock reads as 0

  /** Resolved through the TTL cache — the hot path never pays the store (§runtime mode switch "hot path"). */
  /**
   * What a failed leg costs this agent's user. Resolved ONLY when a leg actually fails: the
   * healthy path never pays a settings read, so wiring the switch costs nothing on the turns
   * that matter. Not cached — an operator flipping a safety switch must see it land on the very
   * next turn, and failures are rare enough that the read is noise.
   *
   * Fail-open applies to the switch itself: an unreachable row reads as `"open"`. A store that
   * is down must not be able to block chat, or the switch would be a single point of blockage —
   * the exact failure it exists to govern.
   */
  async function resolveFailMode(agent: string): Promise<FailMode> {
    if (failModes === undefined) return "open";
    try {
      return await failModes.resolve(agent);
    } catch (err) {
      logger.error("fail-mode store unreachable — reading as open", { agent, error: errorMessage(err) });
      return "open";
    }
  }

  /**
   * The verdict for a leg that could not evaluate. Fail-open by default: an allow, flagged,
   * confidence 0 — the guard saying "I do not know" and getting out of the way. Fail-closed when
   * the operator has flipped this agent's switch: a block, because they would rather refuse the
   * turn than let one through unexamined.
   *
   * Either way it is a real verdict and flows through ⑥ like any other, so shadow mode converts
   * the block and flipping to shadow lifts it — the switch cannot create a block that mode
   * semantics do not govern.
   */
  async function failedLeg(agent: string, input: GuardInput, leg: string, startedAt: number): Promise<Verdict> {
    if ((await resolveFailMode(agent)) === "closed") {
      const verdict = blockVerdict(input.modality, elapsed(startedAt));
      return { ...verdict, leg, flagged: true, reason: MODEL_UNAVAILABLE_REASON, failedOpen: true };
    }
    return { ...allowVerdict(input.modality, elapsed(startedAt), true, leg), failedOpen: true };
  }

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
   * The stored judge bands, resolved through the TTL cache — the hot path never pays the store.
   * `null` caches an ABSENT row, so a store miss is not re-queried on every check; a stored row
   * overlays ONLY llmAllow/llmBlock onto the otherwise-identical resolution (tauPass/tauBlock/
   * margin stay the config's). A row that resolves to `null` reads as absent too — same
   * remembering, no overlay, no error (it is an absence, not a failure). No store wired → the
   * resolution is exactly what the cascade handed its legs before the thresholds API, and the
   * cache is never touched. Fail-open like resolveMode: an unreachable store bands on the
   * un-overlaid resolution and writes nothing into the cache, so the next check re-queries it
   * rather than remembering the outage.
   */
  async function resolveLegThresholds(agent: string): Promise<Required<ThresholdOverrides>> {
    const resolved = resolveThresholds(config, agent);
    if (!thresholds) return resolved;          // absent port → byte-identical to the pre-API cascade
    const cached = thresholdCache.get(agent);
    if (cached !== undefined) {
      if (cached === null) return resolved;    // an absent row, remembered — nothing to overlay
      return { ...resolved, llmAllow: cached.llmAllow, llmBlock: cached.llmBlock };
    }
    try {
      const stored = await thresholds.resolve(agent);
      thresholdCache.set(agent, stored ?? null);   // successes only — a broken store retries on the next check
      // absent row — `null` included, which a pg row of deserialized NULLs hands back. The write
      // guard above already reads `?? null`, so the read-back must too: an absence is remembered
      // and bands nothing, not logged as a store failure.
      if (stored == null) return resolved;
      return { ...resolved, llmAllow: stored.llmAllow, llmBlock: stored.llmBlock };
    } catch (err) {
      logger.error("threshold resolve failed — using the configured bands", {
        agent,
        error: errorMessage(err),
      });
      return resolved;
    }
  }

  /**
   * §cascade ⑥d: drift is the streak ledger — an allow resets it, a redirect feeds it, a block
   * verdict is already terminal. Ruled scope (review round 1): `record` sees only verdicts derived
   * from actual content evaluation, so an empty turn, a disabled mode, a thrown leg, and the drift
   * gate's own BLOCK never reach it — an all-abstain ALLOW does (that was an evaluated turn).
   * Nor does a converted file turn: its thresholds are unfitted, and the streak is a lockout.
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

        // ① empty turn (no text AND no attachments): nothing to evaluate — allowed and flagged in every mode
        if (input.content.trim() === "" && (input.attachments?.length ?? 0) === 0) {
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
          // there is no map, so the default cascade bands identically to before), a wired
          // threshold store overlays its llmAllow/llmBlock onto that (LRU-cached), and the
          // result rides the context every leg receives — legs never consult the globals.
          const legCtx = { thresholds: await resolveLegThresholds(agent) };
          for (const leg of legs) {
            let result: LegResult;
            try {
              if (!leg.supports(input)) continue;
              result = await leg.evaluate(input, legCtx);
            } catch (err) {
              // a leg that throws is broken, not abstaining — fail open rather than trust later legs
              logger.error("guard leg threw — failing open", { leg: leg.name, agent, error: errorMessage(err) });
              return emit(
                withBands(await failedLeg(agent, input, leg.name, startedAt), bands),
                agent,
                identityKey,
                input.meta.sessionId,
              );
            }
            if (result.bands !== undefined) Object.assign(bands, result.bands);
            if (result.verdict !== undefined) {
              // a leg that could not evaluate is not the same as a leg that allowed: the agent's
              // fail-mode switch decides which, and "closed" refuses the turn instead
              winner = result.failedOpen === true
                ? await failedLeg(agent, input, leg.name, startedAt)
                : result.verdict;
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
        // a file turn converts exactly as shadow converts: multimodal thresholds are not fitted
        // yet, so an unfitted deflect must not feed a streak that stacks a 24-hour block. One
        // carve-out: a drift-gate block (leg "drift", the only verdict that leg name produces) is
        // never converted — a drift-gate lockout is identity policy earned from text, and it
        // binds every modality, so it is never converted by the multimodal telemetry gate.
        // Shadow stays unconditional: nothing blocks in shadow, modality-independent.
        const multimodalTelemetryOnly =
          input.modality !== "text" && config.multimodalEnforce !== true && verdict.leg !== "drift";
        if ((mode === "shadow" || (mode === "enforce" && multimodalTelemetryOnly)) && verdict.action !== "allow") {
          // telemetry only — the deflection survives as `originalAction`, never as a block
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

    /**
     * Cache invalidation for the thresholds API: a same-process set drops the agent's entry so
     * its bands land on the very next check; un-scoped (a set across "all"), every entry goes.
     * No store wired → nothing was ever cached, so this is a no-op either way.
     */
    refreshThresholds(agent?: string): void {
      if (agent === undefined) thresholdCache.clear();
      else thresholdCache.delete(agent);
    },
  };
}

/** No evidence was evaluated (an empty turn, an abstain, a disabled mode, a fail-open) → confidence 0, flagged when it mattered. */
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

import {
  type DriftStore, type LoggerPort, type TopicGuardConfig, type VerdictAction,
} from "./types";

/** No-op sink for consumers that inject no logger — fail-open still resolves, just unlogged. */
const NOOP_LOGGER: LoggerPort = { error: () => {} };

const MS_PER_HOUR = 3_600_000;

/** Wall clock as a `() => Date` (the dep is `() => Date` because `DriftStore.block` takes one). */
const wallClock = () => new Date();

export interface DriftTrackerDeps {
  store: DriftStore;
  config: TopicGuardConfig;
  logger?: LoggerPort;   // absent → failures fail open without a log line
  now?: () => Date;      // absent → the wall clock; injected so tests pin the block deadline exactly
}

/**
 * Drift leg (design doc §Drift tracking, §cascade ⑥d): the server-owned consecutive-redirect
 * streak per identity. Any ALLOW resets the streak to 0; reaching `driftStreakThreshold`
 * consecutive redirects blocks the identity for `driftBlockHours` (a block verdict itself
 * neither touches the streak nor persists anything — blocking is drift's own job, and the
 * orchestrator turns a block verdict into BLOCK without consulting the store).
 *
 * The streak persists across a block ("consecutive" means no ALLOW intervened — a block window
 * is not an allow): an expired block followed by another deflect re-blocks immediately, so the
 * window cannot be waited out. An ALLOW resets the streak even while a block window is active
 * (the design letter has no blocked-state exception), but never lifts the block — `isBlocked`
 * is the sole gating authority, and only the store's expiry lifts it.
 *
 * Fail-open is a design constant (§cascade ⑥): ANY store failure resolves `{blocked: false}`
 * and logs — a broken drift store must never break the turn.
 */
export class DriftTracker {
  private readonly store: DriftStore;
  private readonly config: TopicGuardConfig;
  private readonly logger: LoggerPort;
  private readonly now: () => Date;

  constructor(deps: DriftTrackerDeps) {
    this.store = deps.store;
    this.config = deps.config;
    this.logger = deps.logger ?? NOOP_LOGGER;
    this.now = deps.now ?? wallClock;
  }

  async isBlocked(identityKey: string): Promise<boolean> {
    try {
      return await this.store.isBlocked(identityKey);
    } catch (err) {
      // a rejecting lookup must not throw into the caller's turn — fail open instead
      this.logger.error("drift isBlocked failed open — not blocking", {
        identityKey,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** Called by the orchestrator after a verdict: feeds the streak, reports whether to block. */
  async record(identityKey: string, action: VerdictAction): Promise<{ blocked: boolean }> {
    try {
      switch (action) {
        case "block":
          return { blocked: true };                              // already a block — streak untouched
        case "allow":
          // "streak resets on any ALLOW" (design letter) — even while a block window is active
          await this.store.setStreak(identityKey, 0);
          return { blocked: false };
        case "redirect": {
          // a blocked identity keeps its window intact: no streak write, no new block write
          if (await this.store.isBlocked(identityKey)) return { blocked: true };
          const streak = (await this.store.getStreak(identityKey)) + 1;
          await this.store.setStreak(identityKey, streak);
          if (streak >= this.config.driftStreakThreshold) {
            await this.store.block(identityKey, this.blockDeadline());
            return { blocked: true };
          }
          return { blocked: false };
        }
        default: {
          const exhaustive: never = action;   // a fourth VerdictAction fails the build right here
          throw new Error(`unhandled verdict action: ${String(exhaustive)}`);
        }
      }
    } catch (err) {
      this.logger.error("drift tracker failed open — not blocking", {
        identityKey,
        action,
        error: err instanceof Error ? err.message : String(err),
      });
      return { blocked: false };
    }
  }

  private blockDeadline(): Date {
    return new Date(this.now().getTime() + this.config.driftBlockHours * MS_PER_HOUR);
  }
}

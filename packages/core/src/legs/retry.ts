import type { TopicGuardConfig } from "../types";

/**
 * The one retry loop both legs use, so the two cannot drift.
 *
 * This is Google's client-library policy — "truncated exponential backoff with jitter" — run an
 * order of magnitude faster, because a chat turn cannot wait out a mail sync. The shape is theirs:
 * `initialDelayMs * multiplier^n` per wait, capped at `maxDelayMs`, spread by `jitter`, and
 * bounded by BOTH `maxAttempts` and `totalTimeoutMs`. The total window wins when they disagree,
 * exactly as `totalTimeout` does in gax: an outage should stop costing the user time, not keep
 * spending it because a count has not run out.
 *
 * Jitter is not decoration. Without it, every instance that failed together retries together,
 * and the provider's 429 becomes a self-inflicted stampede at exactly the moment it is already
 * shedding load. The spread is ±`jitter` around the nominal delay — 0.5 means anywhere from half
 * to one-and-a-half times, which is Google's own randomizationFactor default.
 *
 * What this deliberately does NOT do is adapt to how a failure arrived. An earlier cut skipped
 * the retry when the port had timed out, on the grounds that the budget was already spent — and
 * that was a bypass: a fast 429 earned a second attempt while a SLOW failure earned none, so an
 * attacker who could make the model hang got a guaranteed fail-open. Hence the rule below: the
 * FIRST retry is unconditional, whatever the window says. Every failure gets at least one more
 * chance, and only after that does the clock decide.
 */

/** The knobs, all required — DEFAULT_CONFIG carries the values, a caller overrides what it wants. */
export interface RetryPolicy {
  /** Wait before the first retry. */
  initialDelayMs: number;
  /** Growth per retry. The nominal wait is `initialDelayMs * multiplier^n`. */
  multiplier: number;
  /** Cap on any single wait, so a long outage cannot push one sleep into the seconds. */
  maxDelayMs: number;
  /** Spread around the nominal delay: 0.5 means half to one-and-a-half times. 0 disables. */
  jitter: number;
  /** Hard bound on attempts, including the first. */
  maxAttempts: number;
  /**
   * Wall clock the whole loop may spend. The last wait is cut to land on the deadline rather
   * than skipped, so the window is used to its edge instead of abandoned early.
   */
  totalTimeoutMs: number;
}

/**
 * The policy out of a config, every unset knob falling back to its default. Optional fields and a
 * reader, rather than required fields, so an implementer building a config literal by hand does
 * not break the day this grows.
 */
export function retryPolicyOf(config: TopicGuardConfig): RetryPolicy {
  return {
    initialDelayMs: config.retryInitialDelayMs ?? 50,
    multiplier: config.retryMultiplier ?? 2,
    maxDelayMs: config.retryMaxDelayMs ?? 500,
    jitter: config.retryJitter ?? 0.5,
    maxAttempts: config.retryMaxAttempts ?? 5,
    totalTimeoutMs: config.retryTotalTimeoutMs ?? 5_000,
  };
}

/** The default jitter source. Injected so a test can pin the spread. */
const random = (): number => Math.random();

export async function retryWithBackoff<T>(
  policy: RetryPolicy,
  run: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  onRetry: (failure: unknown, delayMs: number) => void,
  nextRandom: () => number = random,
): Promise<T> {
  const startedAt = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (failure) {
      const isLast = attempt >= policy.maxAttempts;
      const nominal = Math.min(policy.initialDelayMs * policy.multiplier ** (attempt - 1), policy.maxDelayMs);
      const spread = nominal * policy.jitter;
      let delay = nominal + (nextRandom() * 2 - 1) * spread;
      // The FIRST retry is unconditional. Every later one is the window's to refuse — but the
      // window only ever SHORTENS a wait, it never refuses one that has not happened yet.
      if (attempt > 1) {
        const left = policy.totalTimeoutMs - (Date.now() - startedAt);
        if (left <= 0) throw failure;
        delay = Math.min(delay, left); // land on the deadline rather than overshoot it
      }
      if (isLast) throw failure;
      onRetry(failure, delay);
      await sleep(delay);
    }
  }
}

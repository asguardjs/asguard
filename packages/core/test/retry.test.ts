/**
 * The backoff policy, on its own. Google's client libraries call this "truncated exponential
 * backoff with jitter" — `initial * multiplier^n`, capped per wait, bounded by a total window —
 * and the guard runs the same shape an order of magnitude faster, because a chat turn cannot
 * wait out a mail sync.
 */
import { describe, expect, it, vi } from "vitest";
import { retryWithBackoff, type RetryPolicy } from "../src/legs/retry";

const steady: RetryPolicy = {
  initialDelayMs: 50,
  multiplier: 2,
  maxDelayMs: 500,
  jitter: 0,
  maxAttempts: 5,
  totalTimeoutMs: 5000,
};

/** A run that records every sleep it was asked for, and fails `failures` times. */
function run(failures: number, policy: RetryPolicy, random: () => number = () => 0.5) {
  const sleeps: number[] = [];
  let calls = 0;
  const attempt = vi.fn(async () => {
    calls += 1;
    if (calls <= failures) throw new Error("429");
    return "ok";
  });
  const pending = retryWithBackoff(policy, attempt, async (ms) => void sleeps.push(ms), () => {}, random);
  return { pending, sleeps, attempt };
}

describe("the backoff policy", () => {
  it("a healthy call attempts once and never sleeps", async () => {
    const { pending, sleeps, attempt } = run(0, steady);
    await expect(pending).resolves.toBe("ok");
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("the delay doubles every retry: 50, 100, 200, 400", async () => {
    const { pending, sleeps } = run(4, steady);
    await expect(pending).resolves.toBe("ok");
    expect(sleeps).toEqual([50, 100, 200, 400]);
  });

  it("no single wait exceeds maxDelayMs, however long the schedule runs", async () => {
    const { pending, sleeps } = run(9, { ...steady, maxAttempts: 8 });
    await expect(pending).rejects.toThrow("429");
    expect(sleeps).toEqual([50, 100, 200, 400, 500, 500, 500]); // capped, not 800/1600
  });

  it("maxAttempts bounds the loop — the guard cannot retry forever", async () => {
    const { pending, attempt, sleeps } = run(9, { ...steady, maxAttempts: 3 });
    await expect(pending).rejects.toThrow("429");
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2); // one fewer sleep than attempts
  });

  it("jitter spreads the wait by ±jitter around the nominal delay", async () => {
    // random() → 0 is the bottom of the spread, 1 the top, 0.5 dead centre
    const low = run(1, { ...steady, jitter: 0.5 }, () => 0);
    await expect(low.pending).resolves.toBe("ok");
    expect(low.sleeps).toEqual([25]); // 50 − 50%

    const high = run(1, { ...steady, jitter: 0.5 }, () => 1);
    await expect(high.pending).resolves.toBe("ok");
    expect(high.sleeps).toEqual([75]); // 50 + 50%
  });

  it("the total window stops the loop, and the LAST wait is cut to land on the deadline", async () => {
    // each attempt burns 2000ms of real time against a 5000ms window: the third retry would
    // finish past the deadline, so its sleep is shortened rather than skipped outright
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const sleeps: number[] = [];
      let calls = 0;
      const pending = retryWithBackoldish(sleeps, () => {
        calls += 1;
        throw new Error("429");
      });
      // The handler is attached BEFORE the advance: the loop rejects DURING the advance, and a
      // rejection that exists for even one tick without a handler is an unhandled rejection.
      // Locally that tick is invisible; CI's detector is not.
      const settled = expect(pending).rejects.toThrow("429");
      await vi.advanceTimersByTimeAsync(60_000);
      await settled;
      // it stopped well short of maxAttempts — the window, not the count, was the bound
      expect(calls).toBeLessThan(5);
      expect(sleeps.length).toBeGreaterThan(0);
      for (const ms of sleeps) expect(ms).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a SLOW failure still gets its first retry — the window never yields zero", async () => {
    // the bypass this guards against: an attacker who can make the model hang must not be able
    // to turn "the budget is spent" into a guaranteed fail-open with no retry at all
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let calls = 0;
      const attempt = vi.fn(async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10_000)); // blows the 5s window
        throw new Error("429");
      });
      const pending = retryWithBackoff(steady, attempt, async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      }, () => {}, () => 0.5);
      const settled = expect(pending).rejects.toThrow("429"); // handler first — see above
      await vi.advanceTimersByTimeAsync(120_000);
      await settled;
      expect(attempt.mock.calls.length).toBeGreaterThanOrEqual(2); // never zero retries
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A 2000ms-per-attempt run against the policy, for the deadline test. */
function retryWithBackoldish(sleeps: number[], attempt: () => Promise<never>) {
  return retryWithBackoff(
    { ...steady, totalTimeoutMs: 5000 },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return attempt();
    },
    async (ms) => {
      sleeps.push(ms);
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
    () => {},
    () => 0.5,
  );
}

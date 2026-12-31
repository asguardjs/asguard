/**
 * The one retry loop both legs use, so the two cannot drift.
 *
 * `backoffMs` is the delay BEFORE each retry — one entry per retry, so its length is the retry
 * count and `[]` disables retrying entirely. A provider that is shedding load answers fast, and
 * asking it again immediately is how a client turns a hiccup into an outage; the schedule grows
 * so each successive ask lands further from the last.
 *
 * What this deliberately does NOT do is adapt to how the failure arrived. An earlier cut skipped
 * the retry when the port had timed out, on the grounds that the budget was already spent — and
 * that was a bypass: a fast 429 earned a second attempt while a SLOW failure earned none, so an
 * attacker who could make the model hang got a guaranteed fail-open. Every failure takes the same
 * schedule here. The count is fixed and the worst case is bounded; the cost of that is the point.
 */

export async function retryWithBackoff<T>(
  backoffMs: readonly number[],
  run: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  onRetry: (failure: unknown, delayMs: number) => void,
): Promise<T> {
  for (let retry = 0; ; retry += 1) {
    try {
      return await run();
    } catch (failure) {
      const delay = backoffMs[retry];
      if (delay === undefined) throw failure; // the schedule is spent — fail open to the caller
      onRetry(failure, delay);
      await sleep(delay);
    }
  }
}

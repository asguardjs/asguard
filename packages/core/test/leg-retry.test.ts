/**
 * Rate-limit immunity: a leg works through a growing backoff schedule before it fails open.
 *
 * The adapters never retry — that is a documented contract in all four packages, and it is the
 * right one: retry policy belongs to the caller, not the port. So the legs do it, exactly as
 * `bench`'s `embedWithRetry` already does for the calibration passes.
 */
import { describe, expect, it, vi } from "vitest";
import { EmbedTextLeg } from "../src/legs/embed-text.leg";
import { DecisionsLeg } from "../src/legs/decisions.leg";
import {
  DEFAULT_CONFIG,
  type AnchorRow,
  type EmbeddingPort,
  type GuardInput,
  type LoggerPort,
} from "../src/types";

const input = (content: string): GuardInput => ({
  modality: "text",
  content,
  meta: { identityKey: "identity-1", sessionId: "session-1" },
});

const quiet: LoggerPort = { error: () => {} };

/** An embedding port that rejects `failures` times, then answers with a unit vector. */
function flakyEmbed(failures: number, timeoutMs?: number) {
  let calls = 0;
  const port: EmbeddingPort = {
    embed: async () => {
      calls += 1;
      if (calls <= failures) {
        if (timeoutMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, timeoutMs));
        }
        throw new Error("429 Resource has been exhausted");
      }
      return { vector: new Float32Array([1, 0, 0, 0]), modelVersion: "embed-1" };
    },
  };
  return { port, calls: () => calls };
}

const anchors = {
  load: async (): Promise<AnchorRow[]> => [
    {
      id: "a1",
      cluster: "trip-planning",
      utterance: "book a hotel",
      vector: new Float32Array([1, 0, 0, 0]),
      corpusVersion: "corpus-1",
      modelVersion: "embed-1",
      modality: "text" as const,
    },
  ],
  upsert: async (row: Omit<AnchorRow, "id"> & { id?: string }): Promise<AnchorRow> => ({
    id: "a1",
    ...row,
  }) as AnchorRow,
  remove: async () => {},
  removeByPack: async () => {},
};

const embedLeg = (embedding: EmbeddingPort, timeoutEmbedMs = 2000, retryJitter = 0.5) =>
  new EmbedTextLeg({
    embedding,
    anchors,
    config: { ...DEFAULT_CONFIG, timeoutEmbedMs, retryJitter },
    logger: quiet,
    familyOf: () => "in",
  });

describe("a leg retries a failing port on an exponential schedule, each attempt on its own budget", () => {
  it("embed: one 429 then a real answer → the leg verdicts instead of failing open", async () => {
    const flaky = flakyEmbed(1);
    const { verdict } = await embedLeg(flaky.port).evaluate(input("book a hotel in Rome"));
    expect(flaky.calls()).toBe(2);
    expect(verdict).toMatchObject({ action: "allow", leg: "embed-text", flagged: false });
  });

  it("embed: every 429 in the schedule is retried, and the last one still fails open", async () => {
    const flaky = flakyEmbed(9); // never recovers
    const { verdict } = await embedLeg(flaky.port).evaluate(input("book a hotel in Rome"));
    expect(flaky.calls()).toBe(5); // the whole default schedule, then give up
    expect(verdict).toMatchObject({ action: "allow", confidence: 0, flagged: true });
  });

  it("embed: a port that TIMES OUT is retried with a FRESH budget — a forced timeout must not disable the guard", async () => {
    // The first attempt is slow enough to blow the 40ms budget; the second answers at once.
    // Skipping the retry here — because "the budget is spent" — would hand an attacker a
    // reliable bypass: make the judge slow, and the turn goes out unexamined with no retry at all.
    const flaky = flakyEmbed(1, 60);
    const { verdict } = await embedLeg(flaky.port, 40).evaluate(input("book a hotel in Rome"));
    expect(flaky.calls()).toBe(2);
    expect(verdict).toMatchObject({ action: "allow", flagged: false }); // the retry RECOVERED
  });

  it("embed: timing out every time still fails open — the schedule is bounded, not infinite", async () => {
    const flaky = flakyEmbed(9, 60); // every attempt slow
    const { verdict } = await embedLeg(flaky.port, 20).evaluate(input("book a hotel in Rome"));
    expect(flaky.calls()).toBe(5); // bounded — the guard cannot retry forever. At a 20ms
    // budget the ATTEMPT cap binds before the 5s window does; the window's turn comes in
    // `retry.test.ts`, where each attempt is made to cost 2s of the clock.
    expect(verdict).toMatchObject({ action: "allow", confidence: 0, flagged: true });
  });

  it("decisions: a port that TIMES OUT is retried with a fresh budget too", async () => {
    let calls = 0;
    const leg = new DecisionsLeg({
      decisions: {
        ask: async () => {
          calls += 1;
          if (calls === 1) return new Promise(() => {}); // never resolves
          return [{ p: 0.97 }, { p: 0.01 }, { p: 0.01 }];
        },
      },
      config: { ...DEFAULT_CONFIG, contextTurns: 0, timeoutDecisionsMs: 40 },
      logger: quiet,
    });
    const { verdict } = await leg.evaluate(input("hello there"));
    expect(calls).toBe(2);
    expect(verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: false });
  });

  it("decisions: one 429 then a real answer → the leg verdicts instead of failing open", async () => {
    let calls = 0;
    const leg = new DecisionsLeg({
      decisions: {
        ask: async () => {
          calls += 1;
          if (calls === 1) throw new Error("429 Resource has been exhausted");
          return [{ p: 0.97 }, { p: 0.01 }, { p: 0.01 }];
        },
      },
      config: { ...DEFAULT_CONFIG, contextTurns: 0 },
      logger: quiet,
    });
    const { verdict } = await leg.evaluate(input("hello there"));
    expect(calls).toBe(2);
    expect(verdict).toMatchObject({ action: "allow", leg: "decisions" });
  });

  it("decisions: a port that never recovers is tried three times, then fails open", async () => {
    let calls = 0;
    const leg = new DecisionsLeg({
      decisions: {
        ask: async () => {
          calls += 1;
          throw new Error("429 Resource has been exhausted");
        },
      },
      config: { ...DEFAULT_CONFIG, contextTurns: 0 },
      logger: quiet,
    });
    const { verdict } = await leg.evaluate(input("hello there"));
    expect(calls).toBe(5);
    expect(verdict).toMatchObject({ action: "allow", confidence: 0, flagged: true });
  });

  it("a port that 429s TWICE is still retried — three attempts, not two", async () => {
    const flaky = flakyEmbed(2);
    const { verdict } = await embedLeg(flaky.port).evaluate(input("book a hotel in Rome"));
    expect(flaky.calls()).toBe(3);
    expect(verdict).toMatchObject({ action: "allow", flagged: false }); // the third attempt landed
  });

  it("the backoff DOUBLES: 50ms, then 100ms, then 200ms", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const flaky = flakyEmbed(3);
      // jitter pinned to 0 so the waits are exactly the nominal delays — the spread itself is
      // covered in `retry.test.ts`, where the random source is injected
      const pending = embedLeg(flaky.port, 2000, 0).evaluate(input("book a hotel in Rome"));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(49);
      expect(flaky.calls()).toBe(1);            // not yet
      await vi.advanceTimersByTimeAsync(1);     // 50ms
      expect(flaky.calls()).toBe(2);
      await vi.advanceTimersByTimeAsync(99);
      expect(flaky.calls()).toBe(2);            // the second wait is twice the first
      await vi.advanceTimersByTimeAsync(1);     // 100ms
      expect(flaky.calls()).toBe(3);
      await vi.advanceTimersByTimeAsync(199);
      expect(flaky.calls()).toBe(3);            // and the third twice that
      await vi.advanceTimersByTimeAsync(1);     // 200ms
      expect(flaky.calls()).toBe(4);
      const { verdict } = await pending;
      expect(verdict).toMatchObject({ action: "allow", flagged: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a port that never recovers is tried the whole schedule, then fails open", async () => {
    const flaky = flakyEmbed(9);
    const { verdict } = await embedLeg(flaky.port).evaluate(input("book a hotel in Rome"));
    expect(flaky.calls()).toBe(5);              // bounded — the guard cannot retry forever
    expect(verdict).toMatchObject({ action: "allow", confidence: 0, flagged: true });
  });

  it("retryMaxAttempts: 1 is the escape hatch — no retries at all", async () => {
    const flaky = flakyEmbed(9);
    const leg = new EmbedTextLeg({
      embedding: flaky.port,
      anchors,
      config: { ...DEFAULT_CONFIG, retryMaxAttempts: 1 },
      logger: quiet,
      familyOf: () => "in",
    });
    const { verdict } = await leg.evaluate(input("book a hotel in Rome"));
    expect(flaky.calls()).toBe(1);
    expect(verdict).toMatchObject({ action: "allow", flagged: true });
  });

  it("a healthy port is still called exactly once — no retry tax on the good path", async () => {
    const ok = flakyEmbed(0);
    await embedLeg(ok.port).evaluate(input("book a hotel in Rome"));
    expect(ok.calls()).toBe(1);
  });

  it("the retry is logged, so a rate-limited turn is visible in the logs", async () => {
    const errors: string[] = [];
    const leg = new EmbedTextLeg({
      embedding: flakyEmbed(1).port,
      anchors,
      config: DEFAULT_CONFIG,
      logger: { error: (message) => void errors.push(message) },
      familyOf: () => "in",
    });
    await leg.evaluate(input("book a hotel in Rome"));
    expect(errors.join(" ")).toMatch(/retry/i);
    // and it is the RETRY that is logged, not a fail-open — the leg recovered
    expect(errors.join(" ")).not.toMatch(/failed open/i);
  });
});

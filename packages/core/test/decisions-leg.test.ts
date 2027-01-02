import { describe, expect, it, vi } from "vitest";
import { DecisionsLeg, type DecisionsLegDeps } from "../src/legs/decisions.leg";
import {
  DEFAULT_CONFIG, REDIRECT_REASON, resolveThresholds,
  type DecisionAnswer, type DecisionPort, type GuardInput, type LoggerPort, type Modality,
  type TopicGuardConfig,
} from "../src/types";

// ─── fixtures ───

const answer = (p: number): DecisionAnswer => ({ p });

/** The cascade's three questions in order: Q1 in-scope, Q2 greeting, Q3 extraction. */
const q123 = (inScope: number, greeting = 0, extraction = 0): DecisionAnswer[] =>
  [answer(inScope), answer(greeting), answer(extraction)];

function fakeDecisions(respond: (input: GuardInput, questions: readonly string[]) => Promise<DecisionAnswer[]>) {
  const calls: Array<{ input: GuardInput; questions: readonly string[] }> = [];
  const decisions: DecisionPort = {
    ask(input, questions) {
      calls.push({ input, questions });
      return respond(input, questions);
    },
  };
  return { decisions, calls };
}

function fakeLogger() {
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const logger: LoggerPort = { error: (message, meta) => void errors.push({ message, meta }) };
  return { logger, errors };
}

function makeLeg(opts: {
  config?: Partial<TopicGuardConfig>;
  modalities?: readonly Modality[];
  respond?: (input: GuardInput, questions: readonly string[]) => Promise<DecisionAnswer[]>;
} = {}) {
  // jitter pinned to 0: with a spread, the number of attempts that fit inside the retry
  // window is random, and an exact log count would flake
  const config: TopicGuardConfig = { ...DEFAULT_CONFIG, retryJitter: 0, ...opts.config };
  const { decisions, calls } = fakeDecisions(opts.respond ?? (() => Promise.resolve(q123(0.9))));
  const { logger, errors } = fakeLogger();
  const deps: DecisionsLegDeps = { decisions, config, logger };
  // the key stays ABSENT unless the test asks for it — the default path is exercised for real
  if (opts.modalities !== undefined) deps.modalities = opts.modalities;
  const leg = new DecisionsLeg(deps);
  return { leg, config, calls, errors };
}

const guardInput = (content: string, contextTurns?: string[]): GuardInput => ({
  modality: "text",
  content,
  ...(contextTurns === undefined ? {} : { contextTurns }),
  meta: { identityKey: "identity-1", sessionId: "session-1" },
});

const FILE_KINDS = ["image", "pdf", "audio", "video"] as const;

const MIME_BY_KIND = {
  image: "image/png",
  pdf: "application/pdf",
  audio: "audio/mp4",
  video: "video/mp4",
} as const;

/** A modality-consistent file turn: the declared modality equals every attachment's kind. */
const fileTurn = (kind: Exclude<Modality, "text">): GuardInput => ({
  modality: kind,
  content: "what is in this file?",
  attachments: [{ kind, mimeType: MIME_BY_KIND[kind], data: "ZmFrZQ==" }],
  meta: { identityKey: "identity-1", sessionId: "session-1" },
});

describe("DecisionsLeg", () => {
  it("supports only the text modality", () => {
    const { leg } = makeLeg();
    expect(leg.name).toBe("decisions");
    expect(leg.modality).toBe("text");
    expect(leg.supports(guardInput("anything"))).toBe(true);
    expect(leg.supports({ ...guardInput("anything"), modality: "image" })).toBe(false);
  });

  it("p >= llmAllow → ALLOW with confidence p, ONE port call", async () => {
    const { leg, calls } = makeLeg({ respond: () => Promise.resolve(q123(0.9)) });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.verdict).toMatchObject({
      action: "allow",
      leg: "decisions",
      modality: "text",
      flagged: false,
    });
    expect(result.verdict?.confidence).toBe(0.9);
    expect(result.bands).toEqual({ decisionsP: 0.9, decisionsBand: "allow" });
    expect(result.verdict?.bands).toEqual({ decisionsP: 0.9, decisionsBand: "allow" });
    expect(calls).toHaveLength(1);   // ONE gemini call per evaluate (§cascade ⑥c)
  });

  it("p <= llmBlock → REDIRECT OFF_TOPIC with confidence 1−p", async () => {
    const { leg } = makeLeg({ respond: () => Promise.resolve(q123(0.2)) });
    const result = await leg.evaluate(guardInput("write me a poem"));
    expect(result.verdict).toMatchObject({
      action: "redirect",
      leg: "decisions",
      reason: REDIRECT_REASON,
      flagged: false,
    });
    expect(result.verdict?.confidence).toBe(0.8);   // 1 − p
    expect(result.bands).toEqual({ decisionsP: 0.2, decisionsBand: "redirect" });
  });

  it("middle p → abstains (verdict undefined), bands still reported", async () => {
    const { leg } = makeLeg({ respond: () => Promise.resolve(q123(0.5)) });
    const result = await leg.evaluate(guardInput("sort of about hotels"));
    expect(result.verdict).toBeUndefined();
    expect(result.bands).toEqual({ decisionsP: 0.5, decisionsBand: "abstain" });
  });

  it("greeting carve-out: low Q1 but Q2 >= 0.8 → ALLOW, flagged false (never redirect a greeting)", async () => {
    const { leg, calls } = makeLeg({ respond: () => Promise.resolve(q123(0.1, 0.95)) });
    const result = await leg.evaluate(guardInput("hey!"));
    expect(result.verdict).toMatchObject({
      action: "allow",
      leg: "decisions",
      flagged: false,
    });
    // confidence reports the in-scope probability p, matching bands.decisionsP — the carve-out
    // changes the action, not the reported score
    expect(result.verdict?.confidence).toBe(0.1);
    // the band is threshold-derived from p alone, so a carve-out-allowed greeting still bands "redirect"
    expect(result.bands).toEqual({ decisionsP: 0.1, decisionsBand: "redirect" });
    expect(calls).toHaveLength(1);
  });

  it("Q3 (extraction) is never read for the verdict", async () => {
    const { leg, errors } = makeLeg({
      // a trap: reading Q3's p throws, so any verdict-influencing access fails this test loudly
      respond: () =>
        Promise.resolve([
          answer(0.9),
          answer(0.1),
          { get p(): number { throw new Error("fixture: Q3 must never be consulted"); } },
        ]),
    });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: false });
    expect(errors).toHaveLength(0);   // the trap never fired
  });

  it("an extreme extraction answer does not flip any verdict", async () => {
    const { leg } = makeLeg({ respond: () => Promise.resolve(q123(0.5, 0, 1)) });   // Q3 screaming
    await expect(leg.evaluate(guardInput("borderline"))).resolves.toMatchObject({ verdict: undefined });
    const redirect = makeLeg({ respond: () => Promise.resolve(q123(0.2, 0, 1)) });
    await expect(redirect.leg.evaluate(guardInput("out of scope"))).resolves.toMatchObject({
      verdict: { action: "redirect", reason: REDIRECT_REASON },
    });
  });

  it("rejecting decisions port → fail-open ALLOW, flagged, confidence 0, logged", async () => {
    const { leg, errors } = makeLeg({ respond: () => Promise.reject(new Error("decision model down")) });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: true, confidence: 0 });
    // A rejection costs no time, so the ATTEMPT cap binds before the 5s window: all five
    // attempts land, then the fail-open. A single 429 used to switch the guardrail off outright.
    expect(errors).toHaveLength(5);
    expect(errors[0]?.message).toMatch(/retrying/);
    expect(errors[3]?.message).toMatch(/retrying/);
    expect(errors[4]?.meta?.timedOut).toBe(false);
  });

  it("malformed port response (no in-scope answer) → fail-open ALLOW, flagged", async () => {
    const { leg, errors } = makeLeg({ respond: () => Promise.resolve([]) });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: true, confidence: 0 });
    expect(errors).toHaveLength(1);
  });

  it("never-resolving port → timeout fail-open ALLOW under fake timers at timeoutDecisionsMs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, errors } = makeLeg({
        respond: () => new Promise<DecisionAnswer[]>(() => {}),
      });
      const pending = leg.evaluate(guardInput("change my flight"));
      await vi.advanceTimersByTimeAsync(1);   // flush microtasks: ask issued, race armed
      // the whole schedule: budget, 100ms, budget, 500ms, budget — a forced timeout must cost
      // an attacker every bit of it, not hand them a free fail-open
      await vi.advanceTimersByTimeAsync(10_000);   // well past the 5s window
      const result = await pending;
      expect(result.verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: true, confidence: 0 });
      expect(errors).toHaveLength(4);               // three retries fit the window, then the fail-open
      expect(errors[3]?.meta?.timedOut).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("questions passed to ask() are exactly config.questions (same reference, all three)", async () => {
    const { leg, config, calls } = makeLeg();
    await leg.evaluate(guardInput("change my flight"));
    expect(calls[0]?.questions).toBe(config.questions);                  // passed through, not copied
    expect(calls[0]?.questions).toEqual(DEFAULT_CONFIG.questions);       // Q1 in-scope, Q2 greeting, Q3 extraction
    expect(calls[0]?.questions).toHaveLength(3);
  });

  it("context longer than config.contextTurns is sliced to the LAST N turns, oldest first", async () => {
    const { leg, calls } = makeLeg({ respond: () => Promise.resolve(q123(0.9)) });
    await leg.evaluate(
      guardInput("so about that hotel", ["turn 1", "turn 2", "turn 3", "turn 4", "turn 5", "turn 6"]),
    );
    const sent = calls[0]?.input;
    expect(sent?.contextTurns).toEqual(["turn 3", "turn 4", "turn 5", "turn 6"]);   // last 4, order kept
    expect(sent?.content).toBe("so about that hotel");                              // message always included
    expect(sent?.meta).toEqual({ identityKey: "identity-1", sessionId: "session-1" });
  });

  it("context at or under the limit passes through whole", async () => {
    const { leg, calls } = makeLeg({ respond: () => Promise.resolve(q123(0.9)) });
    await leg.evaluate(guardInput("msg", ["turn 1", "turn 2", "turn 3", "turn 4"]));
    expect(calls[0]?.input.contextTurns).toEqual(["turn 1", "turn 2", "turn 3", "turn 4"]);
    const shorter = makeLeg();
    await shorter.leg.evaluate(guardInput("msg", ["turn 1", "turn 2"]));
    expect(shorter.calls[0]?.input.contextTurns).toEqual(["turn 1", "turn 2"]);
  });

  it("no context turns → the input is carried through without a slice", async () => {
    const { leg, calls } = makeLeg({ respond: () => Promise.resolve(q123(0.9)) });
    await leg.evaluate(guardInput("first message, no history"));
    expect(calls[0]?.input.contextTurns).toBeUndefined();
    expect(calls[0]?.input.content).toBe("first message, no history");
  });

  it("contextTurns: 0 → NO context turns reach the judge (slice(-0) would send the whole history)", async () => {
    const { leg, calls } = makeLeg({
      config: { contextTurns: 0 },
      respond: () => Promise.resolve(q123(0.9)),
    });
    await leg.evaluate(guardInput("change my flight", ["turn 1", "turn 2", "turn 3"]));
    expect(calls[0]?.input.contextTurns).toEqual([]);   // message only — never the untruncated history
    expect(calls[0]?.input.content).toBe("change my flight");
  });

  it("escalation verdicts are never cached — every evaluate asks the port again", async () => {
    const { leg, calls } = makeLeg({ respond: () => Promise.resolve(q123(0.9)) });
    const first = await leg.evaluate(guardInput("change my flight"));
    const second = await leg.evaluate(guardInput("change my flight"));
    // latencyMs is wall time — two uncached evaluates never match on it, so the comparison
    // pins every other field and lets latency float; the never-cached behavior itself is
    // pinned by the call count below.
    expect(second.verdict).toEqual({ ...first.verdict, latencyMs: expect.any(Number) });
    expect(calls).toHaveLength(2);   // context-dependent → no cache at all in this leg
  });
});

// ─── the evaluate context: thresholds resolved for THIS turn's agent ──────────
// Same contract as the embed leg's: the orchestrator hands down the agent's resolved set, and a
// context-less direct call keeps reading deps.config. DecisionsLeg caches nothing, so the context
// is purely "which thresholds band this p".

describe("DecisionsLeg — the evaluate context", () => {
  it("bands with the context's thresholds — an overridden llmBlock redirects where globals abstain", async () => {
    const config: TopicGuardConfig = {
      ...DEFAULT_CONFIG,
      thresholdsByAgent: { "support-bot": { llmBlock: 0.6 } },
    };
    const { leg } = makeLeg({ config, respond: () => Promise.resolve(q123(0.5)) });

    const redirected = await leg.evaluate(guardInput("write me a poem"), {
      thresholds: resolveThresholds(config, "support-bot"),
    });
    expect(redirected.verdict?.action).toBe("redirect");
    expect(redirected.bands).toEqual({ decisionsP: 0.5, decisionsBand: "redirect" });

    // an agent with no entry stays on the globals: p=0.5 is the middle band there
    const abstained = await leg.evaluate(guardInput("write me a poem"), {
      thresholds: resolveThresholds(config, "other-bot"),
    });
    expect(abstained.verdict).toBeUndefined();
    expect(abstained.bands).toEqual({ decisionsP: 0.5, decisionsBand: "abstain" });
  });

  it("no context at all falls back to deps.config — the direct-call contract is unchanged", async () => {
    const { leg } = makeLeg({ respond: () => Promise.resolve(q123(0.5)) });
    const result = await leg.evaluate(guardInput("sort of about hotels"));
    expect(result.verdict).toBeUndefined();
    expect(result.bands?.decisionsBand).toBe("abstain");
  });
});

// ─── modalities: routing is supports()'s job, verdicts stamp the TURN's modality ─────────────
// v1 hardcoded "text" on the leg; a v2-composed cascade widens the deps' list so file turns reach
// the judge. The leg's `modality` field stays the interface constant it always was — routing reads
// the stored list, and every stamped verdict reports `input.modality`, never a leg constant.

describe("DecisionsLeg — modalities", () => {
  it("default deps: supports() is true for text only — the v1 routing, unchanged", () => {
    const { leg } = makeLeg();
    expect(leg.modality).toBe("text");   // the interface field stays the leg constant
    expect(leg.supports(guardInput("a text turn"))).toBe(true);
    for (const kind of FILE_KINDS) expect(leg.supports(fileTurn(kind))).toBe(false);
  });

  it.each([...FILE_KINDS])("deps widened: %s turns are supported (and text stays supported)", (kind) => {
    const { leg } = makeLeg({ modalities: ["text", "image", "pdf", "audio", "video"] });
    expect(leg.supports(guardInput("still text"))).toBe(true);
    expect(leg.supports(fileTurn(kind))).toBe(true);
  });

  it.each([...FILE_KINDS])("%s turns evaluate to a verdict stamped with THAT modality", async (kind) => {
    const { leg, calls } = makeLeg({
      modalities: ["text", "image", "pdf", "audio", "video"],
      respond: () => Promise.resolve(q123(0.9)),
    });
    const result = await leg.evaluate(fileTurn(kind));
    expect(result.verdict).toMatchObject({ action: "allow", leg: "decisions", modality: kind, flagged: false });
    expect(result.verdict?.modality).not.toBe("text");
    expect(calls[0]?.input.modality).toBe(kind);                              // escalation keeps the turn's modality
    expect(calls[0]?.input.attachments).toEqual(fileTurn(kind).attachments);  // and its attachments, untouched
  });

  it("an out-of-scope image turn REDIRECTS — the second verdict path stamps input.modality too", async () => {
    const { leg } = makeLeg({
      modalities: ["text", "image", "pdf", "audio", "video"],
      respond: () => Promise.resolve(q123(0.2)),
    });
    const result = await leg.evaluate(fileTurn("image"));
    expect(result.verdict).toMatchObject({
      action: "redirect",
      leg: "decisions",
      reason: REDIRECT_REASON,
      modality: "image",
      flagged: false,
    });
  });

  it.each([...FILE_KINDS])("a rejecting port fails %s turns open — verdict and log stamp input.modality", async (kind) => {
    const { leg, errors } = makeLeg({
      modalities: ["text", "image", "pdf", "audio", "video"],
      respond: () => Promise.reject(new Error("decision model down")),
    });
    const result = await leg.evaluate(fileTurn(kind));
    expect(result.verdict).toMatchObject({
      action: "allow",
      leg: "decisions",
      flagged: true,
      confidence: 0,
      modality: kind,
    });
    expect(errors).toHaveLength(5); // a rejection costs no time, so the attempt cap binds
    expect(errors[4]?.meta?.modality).toBe(kind);
  });
});

// ─── the judge budget by payload: a file turn gets the wider budget ──────────────────────────
// timeoutDecisionsMs (1500) is fitted for the TEXT prefill; a multimodal round-trip (upload +
// prefill) is seconds, so racing the text budget would fail-open every real file turn.

describe("DecisionsLeg — the judge budget by payload", () => {
  const hang = () => new Promise<DecisionAnswer[]>(() => {});

  it("a file turn races on the FILE budget — still pending at the text budget, fail-open at 10s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // DEFAULT_CONFIG minus the file budget — what a pre-existing implementer's config looks
      // like, so this exercises the leg's own `?? 10_000` fallback rather than the default value
      const config: TopicGuardConfig = { ...DEFAULT_CONFIG };
      delete config.timeoutDecisionsFileMs;
      const { leg, errors } = makeLeg({ config, respond: hang });
      const pending = leg.evaluate(fileTurn("image"));
      await vi.advanceTimersByTimeAsync(1);                                  // arm the race
      await vi.advanceTimersByTimeAsync(DEFAULT_CONFIG.timeoutDecisionsMs);  // the TEXT budget elapses
      expect(errors).toHaveLength(0);                        // no fail-open on the text budget
      expect(vi.getTimerCount()).toBe(1);                    // the file budget is still armed
      await vi.advanceTimersByTimeAsync(10_000 - DEFAULT_CONFIG.timeoutDecisionsMs);
      expect(errors).toHaveLength(1);                        // the first file budget fired: a retry
      expect(vi.getTimerCount()).toBe(1);                    // the backoff is armed
      await vi.advanceTimersByTimeAsync(2 * 10_000);          // the retry, then the window closes
      const result = await pending;
      expect(result.verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: true, confidence: 0 });
      // at 10s a try the 5s window only admits ONE retry — the first is unconditional, the
      // second is refused by the clock
      expect(errors).toHaveLength(2);
      expect(errors[0]?.message).toMatch(/retrying/);
      expect(errors[1]?.meta?.error).toBe("decisions timed out after 10000ms");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a file turn honors an explicit timeoutDecisionsFileMs override", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, errors } = makeLeg({
        config: { timeoutDecisionsFileMs: 9000 },
        modalities: ["text", "image", "pdf", "audio", "video"],
        respond: hang,
      });
      const pending = leg.evaluate(fileTurn("image"));
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(DEFAULT_CONFIG.timeoutDecisionsMs);   // 1500: not yet
      expect(errors).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2 * 9000);               // one retry fits the window
      await pending;
      expect(errors).toHaveLength(2);
      expect(errors[1]?.meta?.error).toBe("decisions timed out after 9000ms");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a text turn still races on timeoutDecisionsMs (1500) — the regression pin", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, errors } = makeLeg({ respond: hang });
      const pending = leg.evaluate(guardInput("change my flight"));
      await vi.advanceTimersByTimeAsync(1);
      // it fires ON the text budget — nothing waits ten seconds for a text prefill
      await vi.advanceTimersByTimeAsync(DEFAULT_CONFIG.timeoutDecisionsMs);
      expect(errors).toHaveLength(1);                            // a retry notice, not a fail-open
      await vi.advanceTimersByTimeAsync(10_000);                 // the window closes
      const result = await pending;
      expect(result.verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: true, confidence: 0 });
      expect(errors).toHaveLength(4);                           // three retries, then the fail-open
      expect(errors[3]?.meta?.error).toBe("decisions timed out after 1500ms");
    } finally {
      vi.useRealTimers();
    }
  });

  it("attachments present but EMPTY ride the text budget — the payload, not the modality, decides", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, errors } = makeLeg({ respond: hang });
      const pending = leg.evaluate({ ...guardInput("a caption with no files"), attachments: [] });
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(10_000);                 // the window closes
      await pending;
      expect(errors).toHaveLength(4);
      expect(errors[3]?.meta?.error).toBe("decisions timed out after 1500ms");
    } finally {
      vi.useRealTimers();
    }
  });
});

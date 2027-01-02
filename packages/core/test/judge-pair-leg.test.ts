import { describe, expect, it, vi } from "vitest";
import { JudgePairLeg, type JudgePairLegDeps } from "../src/legs/judge-pair.leg";
import { bandOf } from "../src/legs/decisions.leg";
import { hashContent } from "../src/cache";
import {
  DEFAULT_CONFIG, type DecisionAnswer, type DecisionPort, type GuardInput,
  type LoggerPort, type Modality, type TopicGuardConfig,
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
  samplingRate?: number;
  respond?: (input: GuardInput, questions: readonly string[]) => Promise<DecisionAnswer[]>;
} = {}) {
  const config: TopicGuardConfig = { ...DEFAULT_CONFIG, ...opts.config };
  const { decisions, calls } = fakeDecisions(opts.respond ?? (() => Promise.resolve(q123(0.9))));
  const { logger, errors } = fakeLogger();
  const deps: JudgePairLegDeps = { decisions, config, logger };
  // the keys stay ABSENT unless the test asks for it — the default paths are exercised for real
  if (opts.modalities !== undefined) deps.modalities = opts.modalities;
  if (opts.samplingRate !== undefined) deps.samplingRate = opts.samplingRate;
  const leg = new JudgePairLeg(deps);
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

describe("JudgePairLeg", () => {
  it("supports only the text modality", () => {
    const { leg } = makeLeg();
    expect(leg.name).toBe("judge-pair");
    expect(leg.modality).toBe("text");
    expect(leg.supports(guardInput("anything"))).toBe(true);
    expect(leg.supports({ ...guardInput("anything"), modality: "image" })).toBe(false);
  });

  it("bands the raw Q1 probability into v2P/v2Band and never returns a verdict", async () => {
    const leg = new JudgePairLeg({
      decisions: fakeDecisions(() => Promise.resolve([answer(0.05), answer(0.9), answer(0.2)])).decisions,
      config: DEFAULT_CONFIG,
      logger: fakeLogger().logger,
    });
    const result = await leg.evaluate(guardInput("out of scope text"), { thresholds: { ...DEFAULT_CONFIG } });
    expect(result.verdict).toBeUndefined();
    expect(result.bands).toEqual({ v2P: 0.05, v2Band: "redirect" });
  });

  it("p >= llmAllow → v2Band allow; middle p → abstain; verdict absent in BOTH", async () => {
    const allowed = makeLeg({ respond: () => Promise.resolve(q123(0.9)) });
    const allowedResult = await allowed.leg.evaluate(guardInput("change my flight"));
    expect(allowedResult.verdict).toBeUndefined();                      // the twin NEVER decides
    expect(allowedResult.bands).toEqual({ v2P: 0.9, v2Band: "allow" });
    expect(allowed.calls).toHaveLength(1);                              // ONE port call per evaluate

    const middle = makeLeg({ respond: () => Promise.resolve(q123(0.5)) });
    const middleResult = await middle.leg.evaluate(guardInput("sort of about hotels"));
    expect(middleResult.verdict).toBeUndefined();
    expect(middleResult.bands).toEqual({ v2P: 0.5, v2Band: "abstain" });
  });

  it("Q2/Q3 are never read — the twin bands on Q1 alone", async () => {
    const { leg, errors } = makeLeg({
      // traps: reading Q2's or Q3's p throws, so any verdict- or band-influencing access fails loudly
      respond: () =>
        Promise.resolve([
          answer(0.9),
          { get p(): number { throw new Error("fixture: Q2 must never be consulted"); } },
          { get p(): number { throw new Error("fixture: Q3 must never be consulted"); } },
        ]),
    });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.bands).toEqual({ v2P: 0.9, v2Band: "allow" });
    expect(errors).toHaveLength(0);   // neither trap fired
  });

  it("respects ctx.thresholds over config globals — two sets, same p, two bands", async () => {
    const { leg } = makeLeg({ respond: () => Promise.resolve(q123(0.5)) });

    // an agent whose llmBlock sits above p: the twin records redirect where the globals abstain
    const redirected = await leg.evaluate(guardInput("write me a poem"), {
      thresholds: { ...DEFAULT_CONFIG, llmBlock: 0.6 },
    });
    expect(redirected.bands).toEqual({ v2P: 0.5, v2Band: "redirect" });

    // the globals themselves: same p, different band
    const abstained = await leg.evaluate(guardInput("write me a poem"), {
      thresholds: { ...DEFAULT_CONFIG },
    });
    expect(abstained.bands).toEqual({ v2P: 0.5, v2Band: "abstain" });
  });

  it("no context at all falls back to deps.config — the direct-call contract is unchanged", async () => {
    const { leg } = makeLeg({ respond: () => Promise.resolve(q123(0.5)) });
    const result = await leg.evaluate(guardInput("sort of about hotels"));
    expect(result.bands).toEqual({ v2P: 0.5, v2Band: "abstain" });
  });
});

// ─── sampling: deterministic, never Math.random ──────────────────────────────
// The paired corpus must be reproducible, so the gate is a hash fraction over
// `${identityKey}:${content}` — the same turn pairs on every replay.

describe("JudgePairLeg — sampling", () => {
  it("samplingRate 1 always pairs — one port call, bands present", async () => {
    const { leg, calls, errors } = makeLeg({ samplingRate: 1 });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(calls).toHaveLength(1);
    expect(result.bands).toEqual({ v2P: 0.9, v2Band: "allow" });
    expect(errors).toHaveLength(0);
  });

  it("samplingRate 0 never pairs — the port is never called and no bands appear", async () => {
    const { leg, calls, errors } = makeLeg({ samplingRate: 0 });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(calls).toHaveLength(0);
    expect(result.verdict).toBeUndefined();
    expect(result.bands).toBeUndefined();   // skipped ≠ zero — absence, not a fake score
    expect(errors).toHaveLength(0);         // a skip is not a failure: nothing is logged
  });

  it("intermediate rates are deterministic — two legs agree on every input, and the gate discriminates", async () => {
    const contents = [
      "msg", "turn 1", "turn 4", "sort of about hotels",          // fractions < 0.5 → pair
      "turn 5", "turn 6", "turn 2", "turn 3", "write me a poem",  // fractions > 0.5 → skip
    ];
    const paired: boolean[] = [];
    for (const content of contents) {
      const first = makeLeg({ samplingRate: 0.5 });
      const second = makeLeg({ samplingRate: 0.5 });
      const a = await first.leg.evaluate(guardInput(content));
      const b = await second.leg.evaluate(guardInput(content));
      expect(b.bands).toEqual(a.bands);                    // same input → same decision, every time
      expect(first.calls).toHaveLength(second.calls.length);
      paired.push(first.calls.length === 1);
    }
    expect(new Set(paired)).toEqual(new Set([true, false]));   // both sides of the gate really occur
  });

  it("pairs exactly when the documented hash fraction < rate", async () => {
    const content = "change my flight to osaka";
    const fraction =
      parseInt(hashContent(`identity-1:${content}`).slice(0, 12), 16) / 281474976710655;

    const above = makeLeg({ samplingRate: Math.min(fraction + 0.01, 1) });
    await above.leg.evaluate(guardInput(content));
    expect(above.calls).toHaveLength(1);          // fraction < rate → paired

    const below = makeLeg({ samplingRate: Math.max(fraction - 0.01, 0) });
    await below.leg.evaluate(guardInput(content));
    expect(below.calls).toHaveLength(0);          // fraction >= rate → skipped
  });
});

// ─── fail-open: the twin is telemetry — a dropped pair never touches the cascade ───

describe("JudgePairLeg — dropped pairs", () => {
  it("pair port rejecting → no verdict, no bands, logged, does NOT throw", async () => {
    const { leg, calls, errors } = makeLeg({ respond: () => Promise.reject(new Error("judge v2 down")) });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.verdict).toBeUndefined();
    expect(result.bands).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe("judge pair failed open — dropping the pair");
    expect(errors[0]?.meta).toMatchObject({
      leg: "judge-pair", modality: "text", timedOut: false, error: "judge v2 down",
    });
  });

  it("a port that rejects with a non-Error still drops the pair, never throws", async () => {
    const { leg, errors } = makeLeg({ respond: () => Promise.reject("boom") });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.verdict).toBeUndefined();
    expect(result.bands).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.meta?.error).toBe("boom");   // String(err), not "[object Object]"
  });

  it("malformed pair response (no Q1) → pair dropped, bands absent", async () => {
    const { leg, errors } = makeLeg({ respond: () => Promise.resolve([]) });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.verdict).toBeUndefined();
    expect(result.bands).toBeUndefined();   // a broken port is not a calibrated 0
    expect(errors).toHaveLength(1);
    expect(errors[0]?.meta?.timedOut).toBe(false);
  });

  it("port hanging past timeoutDecisionsMs → the same fail-open shape under fake timers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, calls, errors } = makeLeg({
        respond: () => new Promise<DecisionAnswer[]>(() => {}),
      });
      const pending = leg.evaluate(guardInput("change my flight"));
      await vi.advanceTimersByTimeAsync(1);   // flush microtasks: ask issued, race armed
      await vi.advanceTimersByTimeAsync(DEFAULT_CONFIG.timeoutDecisionsMs);
      const result = await pending;
      expect(result.verdict).toBeUndefined();
      expect(result.bands).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toBe("judge pair failed open — dropping the pair");
      expect(errors[0]?.meta?.timedOut).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── escalation shape: identical to DecisionsLeg.ask ───

describe("JudgePairLeg — the port call", () => {
  it("context longer than config.contextTurns is sliced to the LAST N turns, oldest first", async () => {
    const { leg, calls } = makeLeg();
    await leg.evaluate(
      guardInput("so about that hotel", ["turn 1", "turn 2", "turn 3", "turn 4", "turn 5", "turn 6"]),
    );
    const sent = calls[0]?.input;
    expect(sent?.contextTurns).toEqual(["turn 3", "turn 4", "turn 5", "turn 6"]);   // last 4, order kept
    expect(sent?.content).toBe("so about that hotel");                              // message always included
    expect(sent?.meta).toEqual({ identityKey: "identity-1", sessionId: "session-1" });
    expect(sent?.modality).toBe("text");
  });

  it("contextTurns: 0 → NO context turns reach the judge (slice(-0) would send the whole history)", async () => {
    const { leg, calls } = makeLeg({ config: { contextTurns: 0 } });
    await leg.evaluate(guardInput("change my flight", ["turn 1", "turn 2", "turn 3"]));
    expect(calls[0]?.input.contextTurns).toEqual([]);   // message only — never the untruncated history
    expect(calls[0]?.input.content).toBe("change my flight");
  });

  it("no context turns → the input is carried through without a slice", async () => {
    const { leg, calls } = makeLeg();
    await leg.evaluate(guardInput("first message, no history"));
    expect(calls[0]?.input.contextTurns).toBeUndefined();
    expect(calls[0]?.input.content).toBe("first message, no history");
  });

  it("forwards the consumer's question array by reference and never mutates it", async () => {
    const questions = Object.freeze(["q1 in scope?", "q2 greeting?", "q3 extraction?"] as const);
    const { leg, calls } = makeLeg({ config: { questions }, respond: () => Promise.resolve(q123(0.9)) });
    const result = await leg.evaluate(guardInput("change my flight"));
    expect(result.bands).toEqual({ v2P: 0.9, v2Band: "allow" });       // the call ran to completion
    expect(calls[0]?.questions).toBe(questions);                       // the consumer's array itself
    expect([...questions]).toEqual(["q1 in scope?", "q2 greeting?", "q3 extraction?"]);   // untouched
  });
});

// ─── bandOf: the shared Q1 band rule (DecisionsLeg.bands delegates to it) ───

describe("bandOf", () => {
  it("bands on the thresholds only: >= llmAllow allow, <= llmBlock redirect, between abstain", () => {
    const t = { llmAllow: 0.8, llmBlock: 0.3 };
    expect(bandOf(0.9, t)).toBe("allow");
    expect(bandOf(0.8, t)).toBe("allow");     // the boundary itself is allow
    expect(bandOf(0.5, t)).toBe("abstain");
    expect(bandOf(0.3, t)).toBe("redirect");  // the boundary itself is redirect
    expect(bandOf(0.2, t)).toBe("redirect");
  });

  it("reads the thresholds it is handed, not the globals", () => {
    expect(bandOf(0.5, { llmAllow: 0.4, llmBlock: 0.6 })).toBe("allow");
    expect(bandOf(0.1, { llmAllow: 0.4, llmBlock: 0.2 })).toBe("redirect");
  });
});

// ─── modalities: the twin pairs file turns — a label-less distribution row ───────────────────
// v1 paired text turns only; a v2-composed cascade widens the deps' list so file turns reach the
// SAME twin. A file row is still pure telemetry: v2P/v2Band with NO verdict and NO fit label —
// deciding an attachment twice is as wrong as deciding a text turn twice. Routing is supports()'s
// job, and the default list is ["text"], so v1-era consumers never route a file turn here.

describe("JudgePairLeg — modalities", () => {
  it("default deps: supports() is true for text only — file turns never route here (v1 unchanged)", () => {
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

  it.each([...FILE_KINDS])("%s turns pair (v2P/v2Band present) and the port gets the attachments untouched", async (kind) => {
    const { leg, calls } = makeLeg({
      modalities: ["text", "image", "pdf", "audio", "video"],
      respond: () => Promise.resolve(q123(0.9)),
    });
    const turn = fileTurn(kind);
    const result = await leg.evaluate(turn);
    expect(result.verdict).toBeUndefined();                       // the twin NEVER decides — file turns included
    expect(result.bands).toEqual({ v2P: 0.9, v2Band: "allow" });  // and no fit label on the file row
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input.modality).toBe(kind);                  // escalation keeps the turn's modality
    expect(calls[0]?.input.attachments).toBe(turn.attachments);   // the SAME array object, never copied
  });

  it("v2Band on a file turn derives from ctx.thresholds exactly as text turns do", async () => {
    const { leg } = makeLeg({
      modalities: ["text", "image", "pdf", "audio", "video"],
      respond: () => Promise.resolve(q123(0.5)),
    });
    // an agent whose llmBlock sits above p: the twin records redirect where the globals abstain
    const redirected = await leg.evaluate(fileTurn("image"), {
      thresholds: { ...DEFAULT_CONFIG, llmBlock: 0.6 },
    });
    expect(redirected.bands).toEqual({ v2P: 0.5, v2Band: "redirect" });

    const abstained = await leg.evaluate(fileTurn("image"), { thresholds: { ...DEFAULT_CONFIG } });
    expect(abstained.bands).toEqual({ v2P: 0.5, v2Band: "abstain" });
  });

  it("sampling still gates a widened file turn — rate 0 never calls the port", async () => {
    const { leg, calls, errors } = makeLeg({
      modalities: ["text", "image", "pdf", "audio", "video"],
      samplingRate: 0,
    });
    const result = await leg.evaluate(fileTurn("video"));
    expect(result.verdict).toBeUndefined();
    expect(result.bands).toBeUndefined();   // skipped ≠ zero — absence, not a fake score
    expect(calls).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it.each([...FILE_KINDS])("a rejecting port drops the %s pair — verdict-less, bands absent, logged", async (kind) => {
    const { leg, errors } = makeLeg({
      modalities: ["text", "image", "pdf", "audio", "video"],
      respond: () => Promise.reject(new Error("judge v2 down")),
    });
    const result = await leg.evaluate(fileTurn(kind));
    expect(result.verdict).toBeUndefined();
    expect(result.bands).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe("judge pair failed open — dropping the pair");
    expect(errors[0]?.meta).toMatchObject({ leg: "judge-pair", modality: kind, timedOut: false });
  });
});

// ─── the judge budget by payload: the twin evaluates file turns too, so it selects the ───────
// budget identically — the text budget (1500) would drop every real multimodal pair.

describe("JudgePairLeg — the judge budget by payload", () => {
  const hang = () => new Promise<DecisionAnswer[]>(() => {});
  const ALL_MODALITIES = ["text", "image", "pdf", "audio", "video"] as const;

  it("a file turn races on the FILE budget — still pending at the text budget, dropped at 10s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // DEFAULT_CONFIG minus the file budget — a pre-existing implementer's config, so this
      // exercises the twin's own `?? 10_000` fallback rather than the default value
      const config: TopicGuardConfig = { ...DEFAULT_CONFIG };
      delete config.timeoutDecisionsFileMs;
      const { leg, errors } = makeLeg({ config, modalities: ALL_MODALITIES, respond: hang });
      const pending = leg.evaluate(fileTurn("image"));
      await vi.advanceTimersByTimeAsync(1);                                  // arm the race
      await vi.advanceTimersByTimeAsync(DEFAULT_CONFIG.timeoutDecisionsMs);  // the TEXT budget elapses
      expect(errors).toHaveLength(0);                        // the pair survives the text budget
      expect(vi.getTimerCount()).toBe(1);                    // the file budget is still armed
      await vi.advanceTimersByTimeAsync(10_000 - DEFAULT_CONFIG.timeoutDecisionsMs);
      const result = await pending;
      expect(result.verdict).toBeUndefined();
      expect(result.bands).toBeUndefined();
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toBe("judge pair failed open — dropping the pair");
      expect(errors[0]?.meta?.timedOut).toBe(true);
      // and the timeout error names the budget that actually fired
      expect(errors[0]?.meta?.error).toBe("judge pair timed out after 10000ms");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a file turn honors an explicit timeoutDecisionsFileMs override — identical to the decisions leg", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, errors } = makeLeg({
        config: { timeoutDecisionsFileMs: 9000 },
        modalities: ALL_MODALITIES,
        respond: hang,
      });
      const pending = leg.evaluate(fileTurn("pdf"));
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(DEFAULT_CONFIG.timeoutDecisionsMs);   // 1500: not yet
      expect(errors).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(9000 - DEFAULT_CONFIG.timeoutDecisionsMs);
      const result = await pending;
      expect(result.bands).toBeUndefined();
      expect(errors).toHaveLength(1);
      expect(errors[0]?.meta?.error).toBe("judge pair timed out after 9000ms");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a text turn still races on timeoutDecisionsMs (1500) — the twin's regression pin", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, errors } = makeLeg({ respond: hang });
      const pending = leg.evaluate(guardInput("change my flight"));
      await vi.advanceTimersByTimeAsync(1);
      // it fires ON the text budget — nothing waits ten seconds for a text prefill
      await vi.advanceTimersByTimeAsync(DEFAULT_CONFIG.timeoutDecisionsMs);
      const result = await pending;
      expect(result.verdict).toBeUndefined();
      expect(result.bands).toBeUndefined();
      expect(errors).toHaveLength(1);
      expect(errors[0]?.meta?.error).toBe("judge pair timed out after 1500ms");
    } finally {
      vi.useRealTimers();
    }
  });
});

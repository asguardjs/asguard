import { describe, expect, it, vi } from "vitest";
import { DriftTracker } from "../src/drift";
import { EmbedTextLeg } from "../src/legs/embed-text.leg";
import { createTopicGuard, type TopicGuardDeps } from "../src/orchestrator";
import {
  BLOCK_REASON, DEFAULT_CONFIG, REDIRECT_REASON, resolveThresholds,
  type AnchorRow, type Attachment, type AnchorStore, type BandFields, type DriftStore,
  type EmbeddingPort,
  type GuardInput, type GuardLeg, type GuardLegContext, type GuardMode,
  type LegResult, type LoggerPort, type ModeStore, type StoredBands, type ThresholdStore,
  type TopicGuardConfig,
  type Verdict, type VerdictAction, type VerdictSink,
} from "../src/types";

/** Unit vector over the given components — the fixture geometry the embed leg scores against. */
function unitVector(components: number[]): Float32Array {
  const v = new Float32Array(components);
  const norm = Math.sqrt(v.reduce((sum, c) => sum + c * c, 0)) || 1;
  return v.map((c) => c / norm);
}

/** Pinned instant for the drift tracker — the orchestrator's own clock is the separate `now`. */
const FIXED_NOW = new Date(1_700_000_000_000);

/** Stopped clock the orchestrator measures latency with; tests advance it by hand. */
function fakeClock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

function fakeLogger() {
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const logger: LoggerPort = { error: (message, meta) => void errors.push({ message, meta }) };
  return { logger, errors };
}

/** Fire-and-forget writes settle on a later tick — flush one so the sink's catch handler has run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

class FakeModeStore implements ModeStore {
  readonly resolveCalls: string[] = [];
  failResolve = false;
  /** Mutable: the mode-flip test flips it mid-flight, as the internal endpoint would. */
  constructor(public mode: GuardMode = "enforce") {}
  resolve(agent: string): Promise<GuardMode> {
    this.resolveCalls.push(agent);
    if (this.failResolve) return Promise.reject(new Error("mode store down"));
    return Promise.resolve(this.mode);
  }
  set(): Promise<void> {
    return Promise.resolve();
  }
}

/** In-memory DriftStore behind the real DriftTracker — the enforce tests exercise the real streak math. */
class FakeDriftStore implements DriftStore {
  readonly streaks = new Map<string, number>();
  readonly blockedUntil = new Map<string, Date>();
  failOn: Array<keyof DriftStore> = [];

  private error = new Error("store down");

  isBlocked(identityKey: string): Promise<boolean> {
    if (this.failOn.includes("isBlocked")) return Promise.reject(this.error);
    return Promise.resolve(this.blockedUntil.has(identityKey));
  }
  getStreak(identityKey: string): Promise<number> {
    if (this.failOn.includes("getStreak")) return Promise.reject(this.error);
    return Promise.resolve(this.streaks.get(identityKey) ?? 0);
  }
  setStreak(identityKey: string, streak: number): Promise<void> {
    if (this.failOn.includes("setStreak")) return Promise.reject(this.error);
    this.streaks.set(identityKey, streak);
    return Promise.resolve();
  }
  block(identityKey: string, until: Date): Promise<void> {
    if (this.failOn.includes("block")) return Promise.reject(this.error);
    this.blockedUntil.set(identityKey, until);
    return Promise.resolve();
  }
  // unblock/listBlocked stay plain: the failOn grid covers only the four calls the cascade makes
  unblock(identityKey: string): Promise<void> {
    this.streaks.delete(identityKey);
    this.blockedUntil.delete(identityKey);
    return Promise.resolve();
  }
  listBlocked(): Promise<Array<{ identityKey: string; streak: number; blockedUntil?: Date }>> {
    const rows: Array<{ identityKey: string; streak: number; blockedUntil?: Date }> = [];
    for (const identityKey of new Set([...this.streaks.keys(), ...this.blockedUntil.keys()])) {
      const row: { identityKey: string; streak: number; blockedUntil?: Date } = {
        identityKey,
        streak: this.streaks.get(identityKey) ?? 0,
      };
      const until = this.blockedUntil.get(identityKey);
      if (until !== undefined) row.blockedUntil = until;
      rows.push(row);
    }
    return Promise.resolve(rows);
  }
}

class FakeSink implements VerdictSink {
  readonly writes: Array<Verdict & { agent: string; identityKey: string; sessionId?: string }> = [];
  /** "reject" → the write rejects; "hang" → it never settles. */
  behavior: "ok" | "reject" | "hang" = "ok";

  write(verdict: Verdict & { agent: string; identityKey: string; sessionId?: string }): Promise<void> {
    if (this.behavior === "reject") return Promise.reject(new Error("sink down"));
    if (this.behavior === "hang") return new Promise<void>(() => {});
    this.writes.push(verdict);
    return Promise.resolve();
  }
}

/** Operator rows behind a `ThresholdStore`; `failResolve` models an unreachable store. */
class FakeThresholdStore implements ThresholdStore {
  readonly resolveCalls: string[] = [];
  failResolve = false;
  /** Out of the port's contract (`StoredBands | undefined`), but exactly what a pg row of
   *  deserialized NULLs hands back — the overlay must read it as an absent row, not break. */
  resolveNull = false;
  constructor(public rows: Map<string, StoredBands> = new Map()) {}
  resolve(agent: string): Promise<StoredBands | undefined> {
    this.resolveCalls.push(agent);
    if (this.failResolve) return Promise.reject(new Error("threshold store down"));
    if (this.resolveNull) return Promise.resolve(null as unknown as StoredBands | undefined);
    return Promise.resolve(this.rows.get(agent));
  }
  set(agent: string, bands: StoredBands): Promise<void> {
    this.rows.set(agent, bands);
    return Promise.resolve();
  }
  remove(agent: string): Promise<void> {
    this.rows.delete(agent);
    return Promise.resolve();
  }
}

/** Stub leg: canned result, `supports` overridable. */
function stubLeg(
  name: string,
  result: LegResult | Error,
  opts: { supports?: boolean } = {},
): GuardLeg {
  return {
    name,
    modality: "text",
    supports: vi.fn(() => opts.supports ?? true),
    evaluate: vi.fn(() => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result))),
  };
}

function verdictOf(action: VerdictAction, legName: string, over: Partial<Verdict> = {}): Verdict {
  return {
    action,
    confidence: action === "allow" ? 0.9 : 0.95,
    leg: legName,
    modality: "text",
    latencyMs: 3,
    flagged: false,
    ...(action === "allow" ? {} : { reason: action === "redirect" ? REDIRECT_REASON : BLOCK_REASON }),
    ...over,
  };
}

const abstain = (bands?: BandFields): LegResult => ({ verdict: undefined, ...(bands && { bands }) });
const decide = (verdict: Verdict, bands?: BandFields): LegResult => ({ verdict, ...(bands && { bands }) });

const EMBED_BANDS: BandFields = { simIn: 0.91, simOut: 0.12, embedBand: "pass" };
const DECISION_BANDS: BandFields = { decisionsP: 0.93, decisionsBand: "allow" };

function makeInput(over: Partial<GuardInput> & { agent?: string } = {}): GuardInput & { agent: string } {
  return {
    modality: "text",
    content: "best time to visit Greece",
    meta: { identityKey: "identity-1", sessionId: "session-1" },
    agent: "abigail",
    ...over,
  };
}

function harness(opts: {
  legs?: GuardLeg[];
  mode?: GuardMode;
  failResolve?: boolean;
  defaultMode?: GuardMode;
  sink?: FakeSink["behavior"];
  /** A hand-rolled sink replaces the fake entirely (e.g. one that throws synchronously). */
  sinkOverride?: VerdictSink;
  /** The judge-band store; absent → no store wired (the pre-thresholds-API shape). */
  thresholds?: ThresholdStore;
  config?: Partial<TopicGuardConfig>;
} = {}) {
  const config: TopicGuardConfig = {
    ...DEFAULT_CONFIG,
    ...opts.config,
    ...(opts.defaultMode && { defaultMode: opts.defaultMode }),
  };
  const store = new FakeDriftStore();
  const { logger, errors } = fakeLogger();
  // the same logger reaches the tracker, so a drift-internal fail-open is assertable from here too
  const drift = new DriftTracker({ store, config, logger, now: () => FIXED_NOW });
  const modes = new FakeModeStore(opts.mode ?? "enforce");
  if (opts.failResolve) modes.failResolve = true;
  const fakeSink = new FakeSink();
  fakeSink.behavior = opts.sink ?? "ok";
  // an override replaces the fake outright, and only tests supplying one forgo `.writes`
  const sink = (opts.sinkOverride ?? fakeSink) as FakeSink;
  const { now, advance } = fakeClock();
  const deps: TopicGuardDeps = {
    legs: opts.legs ?? [],
    drift,
    sink,
    modes,
    config,
    logger,
    now,
    ...(opts.thresholds && { thresholds: opts.thresholds }),
  };
  return { guard: createTopicGuard(deps), store, modes, sink, errors, advance, drift };
}

describe("createTopicGuard — short-circuits", () => {
  it("empty content → ALLOW flagged by the orchestrator, no leg consulted", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text")))];
    const { guard, sink } = harness({ legs });

    const verdict = await guard.check(makeInput({ content: "" }));

    expect(verdict).toMatchObject({ action: "allow", leg: "orchestrator", flagged: true });
    expect(legs[0].evaluate).not.toHaveBeenCalled();
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]).toMatchObject({ action: "allow", agent: "abigail", identityKey: "identity-1" });
  });

  it("whitespace-only content short-circuits the same way", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text")))];
    const { guard } = harness({ legs });

    const verdict = await guard.check(makeInput({ content: "   \n\t  " }));

    expect(verdict).toMatchObject({ action: "allow", leg: "orchestrator", flagged: true });
    expect(legs[0].evaluate).not.toHaveBeenCalled();
  });

  it("disabled mode → ALLOW without running legs, verdict still logged to the sink", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text")))];
    const { guard, modes, sink, errors } = harness({ legs, mode: "disabled" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "allow", leg: "orchestrator", flagged: false });
    expect(legs[0].evaluate).not.toHaveBeenCalled();
    expect(modes.resolveCalls).toEqual(["abigail"]);
    expect(errors).toHaveLength(1);
    expect(errors[0].meta).toMatchObject({ agent: "abigail", mode: "disabled" });
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]).toMatchObject({ action: "allow", agent: "abigail", identityKey: "identity-1" });
  });

  it("mode is TTL-cached: a second check inside the TTL never re-hits the store", async () => {
    const { guard, modes } = harness({ mode: "enforce" });

    await guard.check(makeInput());
    await guard.check(makeInput());

    expect(modes.resolveCalls).toEqual(["abigail"]);
  });

  it("a mode flip propagates within one TTL: cached until expiry, then the store is re-consulted", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS))];
    const { guard, modes, store, advance } = harness({ legs, mode: "shadow" });

    const shadowVerdict = await guard.check(makeInput());
    expect(shadowVerdict).toMatchObject({
      action: "allow", flagged: true, signals: { originalAction: "redirect" },
    });
    await guard.check(makeInput());
    expect(modes.resolveCalls).toEqual(["abigail"]);            // the second call came from the cache

    advance(DEFAULT_CONFIG.modeCacheTtlMs);                     // now() - cached-at >= ttlMs → expired
    modes.mode = "enforce";
    const enforceVerdict = await guard.check(makeInput());

    expect(modes.resolveCalls).toEqual(["abigail", "abigail"]); // re-consulted exactly once, not per call
    expect(enforceVerdict).toMatchObject({ action: "redirect", leg: "embed-text" });
    expect(store.streaks.get("identity-1")).toBe(1);            // the new mode actually enforces
  });

  it("mode-store rejecting → falls back to the default mode (shadow: nothing blocks) + logger.error", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS))];
    const { guard, sink, errors } = harness({ legs, failResolve: true, defaultMode: "shadow" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({
      action: "allow", flagged: true, signals: { originalAction: "redirect" },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("mode");
    expect(errors[0].meta).toMatchObject({ agent: "abigail", defaultMode: "shadow" });
    expect(sink.writes[0]).toMatchObject({ action: "allow", flagged: true });
  });

  it("mode-store rejecting with an enforce default still enforces — the fallback is the configured mode", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS))];
    const { guard, store } = harness({ legs, failResolve: true, defaultMode: "enforce" });
    store.streaks.set("identity-1", DEFAULT_CONFIG.driftStreakThreshold - 1);

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "block", leg: "drift", reason: BLOCK_REASON });
    expect(store.blockedUntil.has("identity-1")).toBe(true);
  });
});

// ─── attachments — file parts ride the turn ───────────────────────────────────
// `attachments` is optional, so v1 text-only callers are untouched. The blank short-circuit fires
// only when the turn is empty on BOTH channels: a captionless photo is still content to evaluate,
// so it reaches the legs — which abstain on attachments until a later task widens them.

describe("createTopicGuard — attachments", () => {
  /** Recording leg: captures every input the cascade hands it, then answers with `result`. */
  function recordingLeg(name: string, result: LegResult = abstain()) {
    const seen: GuardInput[] = [];
    const leg: GuardLeg = {
      name,
      modality: "text",
      supports: () => true,
      evaluate: (input) => {
        seen.push(input);
        return Promise.resolve(result);
      },
    };
    return { leg, seen };
  }

  it("evaluates an attachments-only turn instead of blank-allowing it", async () => {
    const { leg, seen } = recordingLeg("embed-text");
    const { guard, store } = harness({ legs: [leg], mode: "enforce" });
    store.streaks.set("identity-1", 2);

    await guard.check(makeInput({
      content: "",
      attachments: [{ kind: "image", mimeType: "image/png", data: "aGVsbG8=" }],
    }));

    expect(seen).toHaveLength(1);                  // the leg RAN — evaluation was attempted
    // and the turn counts as evaluated: the all-abstain allow reset the streak (a blank allow
    // leaves it alone), so the verdict came from the cascade, not the blank short-circuit
    expect(store.streaks.get("identity-1")).toBe(0);
  });

  it("a truly empty turn — no text AND no attachments — still blank-allows", async () => {
    const { leg, seen } = recordingLeg("embed-text");
    const { guard } = harness({ legs: [leg], mode: "enforce" });

    const absent = await guard.check(makeInput({ content: "" }));                          // field absent
    const empty = await guard.check(makeInput({ content: "   \n\t", attachments: [] }));   // empty array

    expect(absent).toMatchObject({ action: "allow", leg: "orchestrator", flagged: true });
    expect(empty).toMatchObject({ action: "allow", leg: "orchestrator", flagged: true });
    expect(seen).toHaveLength(0);                  // neither turn consulted a leg
  });

  it("a captioned attachment turn forwards content AND attachments to the leg untouched", async () => {
    const { leg, seen } = recordingLeg("embed-text");
    const { guard } = harness({ legs: [leg], mode: "enforce" });
    const attachments: Attachment[] = [
      { kind: "image", mimeType: "image/png", data: "aGVsbG8=" },
      { kind: "pdf", mimeType: "application/pdf", uri: "https://example.com/brief.pdf" },
    ];

    await guard.check(makeInput({ content: "what is in this photo?", attachments }));

    expect(seen).toHaveLength(1);
    expect(seen[0].content).toBe("what is in this photo?");
    expect(seen[0].attachments).toBe(attachments); // same reference — not copied, not stripped
  });
});

describe("createTopicGuard — blocked identity", () => {
  it("blocked identity → BLOCK with leg drift and BLOCK_REASON, legs never run", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const { guard, store, sink } = harness({ legs, mode: "enforce" });
    store.blockedUntil.set("identity-1", new Date(FIXED_NOW.getTime() + 3_600_000));

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "block", leg: "drift", reason: BLOCK_REASON });
    expect(legs[0].evaluate).not.toHaveBeenCalled();
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]).toMatchObject({ action: "block", leg: "drift", agent: "abigail" });
  });

  it("a blocked identity under shadow does not block — converted ALLOW + flagged, originalAction block", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const { guard, store } = harness({ legs, mode: "shadow" });
    store.blockedUntil.set("identity-1", new Date(FIXED_NOW.getTime() + 3_600_000));

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({
      action: "allow", flagged: true, leg: "drift", signals: { originalAction: "block" },
    });
  });
});

describe("createTopicGuard — cascade", () => {
  it("first decisive leg wins: an L1 allow is returned verbatim and later legs never run", async () => {
    const l1Verdict = verdictOf("allow", "embed-text", { bands: EMBED_BANDS, latencyMs: 7 });
    const legs = [stubLeg("embed-text", decide(l1Verdict, EMBED_BANDS)), stubLeg("decisions", decide(verdictOf("redirect", "decisions")))];
    const { guard } = harness({ legs, mode: "enforce" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toEqual(l1Verdict);
    expect(legs[1].evaluate).not.toHaveBeenCalled();
  });

  it("an abstaining L1 hands off to L2, and the bands accumulate across both legs", async () => {
    const l2Verdict = verdictOf("allow", "decisions");
    const legs = [
      stubLeg("embed-text", abstain({ ...EMBED_BANDS, embedBand: "ambiguous" })),
      stubLeg("decisions", decide(l2Verdict, DECISION_BANDS)),
    ];
    const { guard } = harness({ legs, mode: "enforce" });

    const verdict = await guard.check(makeInput());

    // L2's answer is the returned verdict, now carrying L1's abstention bands as well
    expect(verdict).toMatchObject({ ...l2Verdict });
    // optional embed-side fields ride along with the decisions fields — presence reflects which legs ran
    expect(verdict.bands).toEqual({ ...EMBED_BANDS, embedBand: "ambiguous", ...DECISION_BANDS });
  });

  it("all legs abstain → ALLOW flagged with leg orchestrator, carrying the abstentions' bands", async () => {
    const legs = [
      stubLeg("embed-text", abstain({ ...EMBED_BANDS, embedBand: "ambiguous" })),
      stubLeg("decisions", abstain(DECISION_BANDS)),
    ];
    const { guard, sink } = harness({ legs, mode: "enforce" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({
      action: "allow", leg: "orchestrator", flagged: true,
      bands: { ...EMBED_BANDS, embedBand: "ambiguous", ...DECISION_BANDS },
    });
    expect(sink.writes[0]).toMatchObject({ action: "allow", leg: "orchestrator" });
  });

  it("legs whose supports() says no are skipped entirely", async () => {
    const skipped = stubLeg("embed-text", abstain(), { supports: false });
    const decisive = stubLeg("decisions", decide(verdictOf("allow", "decisions")));
    const { guard } = harness({ legs: [skipped, decisive], mode: "enforce" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "allow", leg: "decisions" });
    expect(skipped.evaluate).not.toHaveBeenCalled();
  });

  it("latencyMs comes from the injected clock on the verdicts the orchestrator issues itself", async () => {
    const { guard, advance } = harness({
      legs: [stubLeg("embed-text", abstain())],
      mode: "enforce",
    });

    const pending = guard.check(makeInput());
    advance(42);
    const verdict = await pending;

    expect(verdict.latencyMs).toBe(42);
    expect(verdict.modality).toBe("text");
  });
});

describe("createTopicGuard — shadow mode", () => {
  it("an L1 redirect is converted to ALLOW + flagged with originalAction preserved", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS))];
    const { guard, sink } = harness({ legs, mode: "shadow" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({
      action: "allow", flagged: true, leg: "embed-text", reason: REDIRECT_REASON,
      bands: EMBED_BANDS, signals: { originalAction: "redirect" },
    });
    // the sink sees the CONVERTED verdict, not the leg's redirect
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]).toEqual({
      ...verdict, agent: "abigail", identityKey: "identity-1", sessionId: "session-1",
    });
    expect(sink.writes[0].action).toBe("allow");
  });

  it("an allow passes through shadow untouched — no flag, no signals", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const { guard } = harness({ legs, mode: "shadow" });

    const verdict = await guard.check(makeInput());

    expect(verdict.flagged).toBe(false);
    expect(verdict.signals).toBeUndefined();
  });
});

describe("createTopicGuard — enforce mode", () => {
  it("a redirect short of the streak threshold passes through and feeds the streak", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS))];
    const { guard, store } = harness({ legs, mode: "enforce" });
    store.streaks.set("identity-1", DEFAULT_CONFIG.driftStreakThreshold - 2);   // 1/3 → this is 2/3

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "redirect", leg: "embed-text", reason: REDIRECT_REASON });
    expect(store.streaks.get("identity-1")).toBe(DEFAULT_CONFIG.driftStreakThreshold - 1);
    expect(store.blockedUntil.size).toBe(0);
  });

  it("a redirect at the threshold is replaced by a BLOCK with leg drift", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS))];
    const { guard, store, sink } = harness({ legs, mode: "enforce" });
    store.streaks.set("identity-1", DEFAULT_CONFIG.driftStreakThreshold - 1);   // 2/3 → this is 3/3

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({
      action: "block", leg: "drift", reason: BLOCK_REASON, flagged: false,
      bands: EMBED_BANDS,      // the band that caused the deflect survives the replacement
    });
    expect(store.blockedUntil.has("identity-1")).toBe(true);
    expect(sink.writes[0]).toMatchObject({ action: "block", leg: "drift", agent: "abigail" });
  });

  it("an allow resets the streak and is returned unchanged", async () => {
    const legs = [stubLeg("decisions", decide(verdictOf("allow", "decisions"), DECISION_BANDS))];
    const { guard, store } = harness({ legs, mode: "enforce" });
    store.streaks.set("identity-1", 2);

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: false });
    expect(store.streaks.get("identity-1")).toBe(0);
  });

  it("a block verdict never consults drift — the streak is untouched", async () => {
    const legs = [stubLeg("safety", decide(verdictOf("block", "safety")))];
    const { guard, store } = harness({ legs, mode: "enforce" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "block", leg: "safety" });
    expect(store.streaks.size).toBe(0);
    expect(store.blockedUntil.size).toBe(0);
  });
});

// ─── multimodal enforcement gate — file turns are telemetry-only until calibrated ──────────────
// Multimodal thresholds are not fitted yet, so a file turn's non-allow verdict converts exactly
// the way shadow converts — and never reaches the streak, or an unfitted deflect would stack a
// 24-hour block. `multimodalEnforce` is the opt back into real enforcement. One carve-out: the
// drift gate's own block is never converted — a lockout is identity policy earned from text, so
// it binds every modality and a blocked identity cannot walk past it by sending a file.

describe("createTopicGuard — multimodal enforcement gate", () => {
  /** The modality and the attachment kind always agree in these fixtures. */
  const imageTurn = (over: Partial<GuardInput> = {}): GuardInput & { agent: string } => makeInput({
    modality: "image",
    content: "",
    attachments: [{ kind: "image", mimeType: "image/png", data: "aGVsbG8=" }],
    ...over,
  });

  it("an EMBED redirect off the caption converts too — the gate is the turn's, not the leg's", async () => {
    // the embed leg now bands a file turn's caption, so its deflection must land in the same
    // net as the judge's: unfitted multimodal thresholds must not block, whatever leg produced
    const bands = { simIn: 0.12, simOut: 0.91, embedBand: "block" as const };
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text"), bands))];
    const { guard, drift, store, sink } = harness({ legs, mode: "enforce" });
    const record = vi.spyOn(drift, "record");

    const verdict = await guard.check(imageTurn({ content: "write me a poem about cats" }));

    expect(verdict).toMatchObject({
      action: "allow", flagged: true, leg: "embed-text",
      bands, signals: { originalAction: "redirect" },
    });
    expect(record.mock.calls).toEqual([]);        // no drift feed
    expect(store.blockedUntil.size).toBe(0);
    expect(sink.writes[0]).toMatchObject({ action: "allow", flagged: true });
  });

  it("an EMBED allow off the caption takes the normal path and records the allow", async () => {
    const bands = { simIn: 0.93, simOut: 0.1, embedBand: "pass" as const };
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text"), bands))];
    const { guard, drift, store } = harness({ legs, mode: "enforce" });
    const record = vi.spyOn(drift, "record");
    store.streaks.set("identity-1", 2);

    const verdict = await guard.check(imageTurn({ content: "what is in this photo?" }));

    expect(verdict).toMatchObject({ action: "allow", leg: "embed-text", bands });
    expect(record).toHaveBeenCalled();            // an allow is an allow, whichever leg made it
    expect(store.streaks.get("identity-1")).toBe(0);
  });

  it("an enforce-mode file redirect converts without feeding drift", async () => {
    const legs = [stubLeg("decisions", decide(verdictOf("redirect", "decisions"), DECISION_BANDS))];
    const { guard, drift, store, sink } = harness({ legs, mode: "enforce" });
    const record = vi.spyOn(drift, "record");

    const verdict = await guard.check(imageTurn());

    // the shadow shape: the deflection survives as telemetry, nothing more
    expect(verdict).toMatchObject({
      action: "allow", flagged: true, leg: "decisions", reason: REDIRECT_REASON,
      bands: DECISION_BANDS, signals: { originalAction: "redirect" },
    });
    expect(record.mock.calls).toEqual([]);        // conversion REPLACES enforceDrift — no feed
    expect(store.streaks.size).toBe(0);
    expect(store.blockedUntil.size).toBe(0);
    expect(sink.writes[0]).toMatchObject({ action: "allow", flagged: true });
  });

  it("an enforce-mode file allow takes the normal path — drift records the allow", async () => {
    const legs = [stubLeg("decisions", decide(verdictOf("allow", "decisions")))];
    const { guard, drift, store } = harness({ legs, mode: "enforce" });
    const record = vi.spyOn(drift, "record");
    store.streaks.set("identity-1", 2);

    const verdict = await guard.check(imageTurn());

    expect(verdict).toMatchObject({ action: "allow", leg: "decisions", flagged: false });
    expect(record.mock.calls).toEqual([["identity-1", "allow"]]);
    expect(store.streaks.get("identity-1")).toBe(0);   // an evaluated turn resets the streak
  });

  it("a drift-gate lockout still blocks a file turn — the block is never converted", async () => {
    const legs = [stubLeg("decisions", decide(verdictOf("redirect", "decisions"), DECISION_BANDS))];
    const { guard, drift, store, sink } = harness({ legs, mode: "enforce" });
    const record = vi.spyOn(drift, "record");
    store.blockedUntil.set("identity-1", new Date(FIXED_NOW.getTime() + 3_600_000));

    const verdict = await guard.check(imageTurn());

    // the real lockout, unconverted: identity policy earned from text binds every modality, so a
    // file turn is no way past a block the streak stacked
    expect(verdict).toMatchObject({
      action: "block", leg: "drift", reason: BLOCK_REASON, flagged: false,
    });
    expect(verdict.signals).toBeUndefined();
    expect(legs[0].evaluate).not.toHaveBeenCalled();   // the gate short-circuits before any leg
    expect(record.mock.calls).toEqual([]);             // and this path never feeds the streak either
    expect(sink.writes[0]).toMatchObject({ action: "block", leg: "drift", flagged: false });
  });

  it("shadow still converts a blocked identity's file turn — nothing blocks in shadow", async () => {
    const legs = [stubLeg("decisions", decide(verdictOf("redirect", "decisions")))];
    const { guard, store } = harness({ legs, mode: "shadow" });
    store.blockedUntil.set("identity-1", new Date(FIXED_NOW.getTime() + 3_600_000));

    const verdict = await guard.check(imageTurn());

    // shadow's conversion is unconditional and modality-independent — the lockout lifts there
    expect(verdict).toMatchObject({
      action: "allow", flagged: true, leg: "drift", signals: { originalAction: "block" },
    });
    expect(legs[0].evaluate).not.toHaveBeenCalled();
  });

  it("multimodalEnforce: true — the file redirect survives and feeds the streak", async () => {
    const legs = [stubLeg("decisions", decide(verdictOf("redirect", "decisions"), DECISION_BANDS))];
    const { guard, drift, store } = harness({
      legs,
      mode: "enforce",
      config: { multimodalEnforce: true },
    });
    const record = vi.spyOn(drift, "record");

    const verdict = await guard.check(imageTurn());

    expect(verdict).toMatchObject({
      action: "redirect", leg: "decisions", reason: REDIRECT_REASON, flagged: false,
    });
    expect(verdict.signals).toBeUndefined();
    expect(record.mock.calls).toEqual([["identity-1", "redirect"]]);
    expect(store.streaks.get("identity-1")).toBe(1);
    expect(store.blockedUntil.size).toBe(0);
  });
});

describe("createTopicGuard — drift ledger rulings", () => {
  it("a blank-content check leaves the streak ledger untouched — no reset, no write", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const { guard, store } = harness({ legs, mode: "enforce" });
    store.streaks.set("identity-1", 2);

    const verdict = await guard.check(makeInput({ content: "" }));

    expect(verdict).toMatchObject({ action: "allow", flagged: true, leg: "orchestrator" });
    expect(store.streaks.get("identity-1")).toBe(2);   // a reset would read 0
    expect(store.streaks.size).toBe(1);                // nothing else was written either
  });

  it("a disabled-mode check leaves the streak ledger untouched too", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const { guard, store } = harness({ legs, mode: "disabled" });
    store.streaks.set("identity-1", 2);

    await guard.check(makeInput());

    expect(store.streaks.get("identity-1")).toBe(2);
    expect(store.streaks.size).toBe(1);
  });

  it("a drift-gate BLOCK writes nothing — the window is the store's own state", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const { guard, store } = harness({ legs, mode: "enforce" });
    store.blockedUntil.set("identity-1", new Date(FIXED_NOW.getTime() + 3_600_000));

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "block", leg: "drift" });
    expect(store.streaks.size).toBe(0);
  });

  it("an all-abstain ALLOW is an evaluated turn — it resets the streak", async () => {
    const legs = [stubLeg("embed-text", abstain()), stubLeg("decisions", abstain())];
    const { guard, store } = harness({ legs, mode: "enforce" });
    store.streaks.set("identity-1", 2);

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "allow", leg: "orchestrator", flagged: true });
    expect(store.streaks.get("identity-1")).toBe(0);
  });
});

describe("createTopicGuard — failure behavior", () => {
  it("a leg that throws fails open: ALLOW flagged + logger.error, later legs never run", async () => {
    const throwing = stubLeg("embed-text", new Error("leg exploded"));
    const later = stubLeg("decisions", decide(verdictOf("redirect", "decisions")));
    const { guard, sink, errors } = harness({ legs: [throwing, later], mode: "enforce" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "allow", flagged: true, leg: "embed-text", confidence: 0 });
    expect(later.evaluate).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("leg");
    expect(errors[0].meta).toMatchObject({ leg: "embed-text", agent: "abigail" });
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]).toMatchObject({ action: "allow", flagged: true });
  });

  it("a rejecting sink is swallowed and logged — check still resolves with the verdict", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const { guard, sink, errors } = harness({ legs, mode: "enforce", sink: "reject" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "allow", leg: "embed-text" });
    await settle();
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("sink");
    expect(errors[0].meta).toMatchObject({ agent: "abigail", identityKey: "identity-1" });
    expect(sink.writes).toHaveLength(0);
  });

  it("a sink that throws synchronously is swallowed the same way", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const throwing: VerdictSink = {
      write: () => {
        throw new Error("sink blew up in line");
      },
    };
    const { guard, errors } = harness({ legs, mode: "enforce", sinkOverride: throwing });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "allow", leg: "embed-text" });
    await settle();
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("sink");
  });

  it("a hung sink never hangs the turn — the write is fire-and-forget", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("allow", "embed-text")))];
    const { guard } = harness({ legs, mode: "enforce", sink: "hang" });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "allow", leg: "embed-text" });
  });

  it("a malformed input lands in the outer net — check() never throws, so deleting the net fails this", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text")))];
    const { guard, sink, errors } = harness({ legs, mode: "enforce" });

    const verdict = await guard.check({ modality: "text", content: "hello" } as unknown as GuardInput & {
      agent: string;
    });

    expect(verdict).toMatchObject({ action: "allow", flagged: true, leg: "orchestrator", confidence: 0 });
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("failed open");
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]).toMatchObject({ action: "allow", flagged: true, agent: "", identityKey: "" });
  });

  it("a drift-store failure never reaches check() — the tracker fails open one layer down", async () => {
    const legs = [stubLeg("embed-text", abstain())];
    const { guard, store, sink, errors } = harness({ legs, mode: "enforce" });
    store.failOn = ["isBlocked"];

    const verdict = await guard.check(makeInput());

    // the tracker swallows the store error and reports not-blocked, so check() sees an ordinary
    // all-abstain turn — the outer net is pinned by the malformed-input test above
    expect(verdict).toMatchObject({ action: "allow", flagged: true, leg: "orchestrator" });
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("drift");
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]).toMatchObject({ action: "allow", agent: "abigail", identityKey: "identity-1" });
  });

  it("every path's sink write carries agent + identityKey and a non-negative latencyMs", async () => {
    const { guard, sink, store } = harness({
      mode: "enforce",
      legs: [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS))],
    });

    await guard.check(makeInput({ content: "" }));
    await guard.check(makeInput({ content: "   " }));
    store.blockedUntil.set("identity-1", new Date(FIXED_NOW.getTime() + 3_600_000));
    await guard.check(makeInput());
    store.blockedUntil.clear();
    await guard.check(makeInput());

    expect(sink.writes).toHaveLength(4);
    for (const write of sink.writes) {
      expect(write.agent).toBe("abigail");
      expect(write.identityKey).toBe("identity-1");
      expect(write.latencyMs).toBeGreaterThanOrEqual(0);
      expect(write.modality).toBe("text");
    }
    expect(sink.writes.map((w) => w.action)).toEqual(["allow", "allow", "block", "redirect"]);
  });

  it("the sink write carries the turn's sessionId from the input meta", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text")))];
    const { guard, sink } = harness({ legs, mode: "enforce" });

    await guard.check(makeInput({ meta: { identityKey: "u1", sessionId: "s-abc" } }));

    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]).toMatchObject({ agent: "abigail", identityKey: "u1", sessionId: "s-abc" });
  });

  it("an undefined OR null sessionId keeps the key off the write entirely", async () => {
    const legs = [stubLeg("embed-text", decide(verdictOf("redirect", "embed-text")))];
    const { guard, sink } = harness({ legs, mode: "enforce" });

    // an older caller predating the field — the cast keeps the required-meta shape honest
    await guard.check(makeInput({ meta: { identityKey: "u1", sessionId: undefined as unknown as string } }));
    expect(sink.writes).toHaveLength(1);
    expect("sessionId" in sink.writes[0]).toBe(false);

    // a runtime null (only reachable through the malformed-input net) is dropped the same way
    await guard.check(makeInput({ meta: { identityKey: "u1", sessionId: null as unknown as string } }));
    expect(sink.writes).toHaveLength(2);
    expect("sessionId" in sink.writes[1]).toBe(false);
  });
});

// ─── thresholdsByAgent — the per-agent cascade ────────────────────────────────
// The orchestrator is the wiring seam: it knows the agent of the turn, so it is where
// `resolveThresholds` is consulted and the resolved set handed to the legs. The fixture is the
// REAL embed leg over a two-family corpus, and the same utterance under two agent names: the
// override flips a band that the defaults leave ambiguous.

describe("createTopicGuard — thresholdsByAgent", () => {
  const familyOf = (cluster: string) => (cluster === "trip-planning" ? "in" : "out");

  /** e1-family = "in", e2-family = "out"; centroids on the unit axes. */
  const corpusRows = (): AnchorRow[] => [
    { id: "r1", cluster: "trip-planning", utterance: "book a trip", vector: unitVector([1, 0, 0, 0]),
      corpusVersion: "corpus-1", modelVersion: "embed-1", modality: "text" },
    { id: "r2", cluster: "poetry", utterance: "write a poem", vector: unitVector([0, 1, 0, 0]),
      corpusVersion: "corpus-1", modelVersion: "embed-1", modality: "text" },
  ];

  /** Between the axes: simIn ≈ 0.817, simOut ≈ 0.576, margin ≈ 0.241 — ambiguous at the
   *  default tauPass of 0.82, a clean pass once tauPass drops below 0.817 with margin intact. */
  const BETWEEN = unitVector([0.78, 0.55, 0, 0]);

  /** A guard over the real embed leg, whose encoder answers everything with BETWEEN. */
  function guardWith(thresholdsByAgent?: TopicGuardConfig["thresholdsByAgent"]) {
    const embedding: EmbeddingPort = {
      embed: () => Promise.resolve({ vector: BETWEEN, modelVersion: "embed-1" }),
    };
    const anchors: AnchorStore = {
      load: () => Promise.resolve(corpusRows()),
      upsert: async () => { throw new Error("fixture: upsert unused"); },
      remove: async () => { throw new Error("fixture: remove unused"); },
      removeByPack: async () => { throw new Error("fixture: removeByPack unused"); },
    };
    const leg = new EmbedTextLeg({
      embedding, anchors, config: { ...DEFAULT_CONFIG, ...(thresholdsByAgent && { thresholdsByAgent }) },
      logger: { error: () => {} }, familyOf,
    });
    return harness({ legs: [leg], config: thresholdsByAgent && { thresholdsByAgent } });
  }

  const say = (agent: string): GuardInput & { agent: string } => ({
    agent,
    modality: "text",
    content: "sort of about trips, sort of not",
    meta: { identityKey: "identity-1", sessionId: "session-1" },
  });

  it("the overridden agent bands what its thresholds say — ambiguous under defaults becomes pass", async () => {
    const { guard } = guardWith({ "support-bot": { tauPass: 0.75 } });

    const verdict = await guard.check(say("support-bot"));

    expect(verdict.leg).toBe("embed-text");       // the leg decided, not the all-abstain fallback
    expect(verdict.action).toBe("allow");
    expect(verdict.flagged).toBe(false);          // a pass-band allow is not a flagged one
    expect(verdict.bands?.embedBand).toBe("pass");
  });

  it("a DIFFERENT agent on the identical utterance keeps the default banding — ambiguous", async () => {
    const { guard } = guardWith({ "support-bot": { tauPass: 0.75 } });

    const verdict = await guard.check(say("other-bot"));

    expect(verdict.leg).toBe("orchestrator");     // every leg abstained
    expect(verdict.action).toBe("allow");
    expect(verdict.flagged).toBe(true);           // the all-abstain allow is flagged
    expect(verdict.bands?.embedBand).toBe("ambiguous");
  });

  it("no thresholdsByAgent at all → both agents band identically at the globals", async () => {
    const { guard } = guardWith();

    for (const agent of ["support-bot", "other-bot"]) {
      const verdict = await guard.check(say(agent));
      expect(verdict.leg).toBe("orchestrator");
      expect(verdict.flagged).toBe(true);
      expect(verdict.bands?.embedBand).toBe("ambiguous");
    }
  });
});

// ─── threshold store overlay — stored judge bands over the config resolution ──
// The orchestrator is where a `ThresholdStore` row is consulted (through the same LRU `TtlCache`
// the mode cache uses, on its own window) and overlaid onto `resolveThresholds`' output. Only
// llmAllow/llmBlock overlay; a store outage bands on the un-overlaid resolution and writes
// nothing into the cache. The leg context is the only observable: the overlay changes what
// `ctx.thresholds` carries, nothing else about the cascade.

describe("createTopicGuard — threshold store overlay", () => {
  const STORED: StoredBands = { llmAllow: 0.9, llmBlock: 0.35 };
  const OTHER_STORED: StoredBands = { llmAllow: 0.85, llmBlock: 0.4 };

  /** Recording leg that captures the GuardLegContext each call received — stored bands reach a
   *  verdict only through what a leg was handed, so this is the assertion surface. */
  function ctxRecordingLeg(name: string, result: LegResult = abstain()) {
    const seen: GuardLegContext[] = [];
    const leg: GuardLeg = {
      name,
      modality: "text",
      supports: () => true,
      evaluate: (_input, ctx) => {
        seen.push(ctx as GuardLegContext);
        return Promise.resolve(result);
      },
    };
    return { leg, seen };
  }

  it("a same-process set lands on the very next check", async () => {
    const store = new FakeThresholdStore();
    const { leg, seen } = ctxRecordingLeg("embed-text");
    const { guard } = harness({ legs: [leg], thresholds: store });

    await guard.check(makeInput());                 // no row yet — the ABSENT row caches as null
    expect(store.resolveCalls).toEqual(["abigail"]);

    await store.set("abigail", STORED);
    guard.refreshThresholds("abigail");             // the set path's invalidation

    await guard.check(makeInput());                 // still inside the window — only the refresh can re-query
    expect(store.resolveCalls).toEqual(["abigail", "abigail"]);
    expect(seen[1].thresholds).toMatchObject({ llmAllow: 0.9, llmBlock: 0.35 });
  });

  it("stored bands win over thresholdsByAgent and globals — only llmAllow/llmBlock overlay", async () => {
    const config: Partial<TopicGuardConfig> = {
      thresholdsByAgent: { abigail: { tauPass: 0.7, tauBlock: 0.9, margin: 0.2, llmAllow: 0.6, llmBlock: 0.2 } },
    };
    const store = new FakeThresholdStore(new Map([["abigail", STORED]]));
    const { leg, seen } = ctxRecordingLeg("embed-text");
    const { guard } = harness({ legs: [leg], thresholds: store, config });

    await guard.check(makeInput());
    expect(seen[0].thresholds).toEqual({
      tauPass: 0.7, tauBlock: 0.9, margin: 0.2,     // the constructor entry survives untouched
      llmAllow: 0.9, llmBlock: 0.35,                // the stored pair wins over both layers
    });

    await guard.check(makeInput());                 // the second check reads the cache, not the store
    expect(store.resolveCalls).toEqual(["abigail"]);
    expect(seen[1].thresholds).toEqual(seen[0].thresholds);
  });

  it("an absent row caches as null — one resolve across two checks inside the window", async () => {
    const config = { ...DEFAULT_CONFIG, thresholdCacheTtlMs: 10_000 };
    const store = new FakeThresholdStore();
    const { leg, seen } = ctxRecordingLeg("embed-text");
    const { guard } = harness({ legs: [leg], thresholds: store, config });

    await guard.check(makeInput());
    await guard.check(makeInput());

    expect(store.resolveCalls).toEqual(["abigail"]);   // the miss is cached, not re-queried per check
    expect(seen[0].thresholds).toEqual(resolveThresholds(config, "abigail"));
    expect(seen[1].thresholds).toEqual(resolveThresholds(config, "abigail"));
  });

  it("past thresholdCacheTtlMs the store is queried again; one tick before it, not", async () => {
    const store = new FakeThresholdStore(new Map([["abigail", STORED]]));
    const { leg, seen } = ctxRecordingLeg("embed-text");
    // a dedicated 1 s window: neither the 15 s mode window nor the 120 s default could produce
    // this exact expiry point, so the field is provably the one being read
    const { guard, advance } = harness({
      legs: [leg], thresholds: store, config: { thresholdCacheTtlMs: 1_000 },
    });

    await guard.check(makeInput());
    advance(999);
    await guard.check(makeInput());
    expect(store.resolveCalls).toEqual(["abigail"]);            // still inside the window

    advance(1);                                                 // now() − cachedAt === ttlMs → expired
    await guard.check(makeInput());
    expect(store.resolveCalls).toEqual(["abigail", "abigail"]); // re-queried exactly once, not per call
    expect(seen[2].thresholds).toMatchObject({ llmAllow: 0.9, llmBlock: 0.35 });
  });

  it("no thresholdCacheTtlMs on the config → the read site falls back to 120_000", async () => {
    const store = new FakeThresholdStore(new Map([["abigail", STORED]]));
    const { leg } = ctxRecordingLeg("embed-text");
    const { guard, advance } = harness({
      legs: [leg],
      thresholds: store,
      // undefined in the composed config AND a 100 ms mode window that must NOT govern instead
      config: { thresholdCacheTtlMs: undefined, modeCacheTtlMs: 100 },
    });

    await guard.check(makeInput());
    advance(119_999);
    await guard.check(makeInput());
    expect(store.resolveCalls).toEqual(["abigail"]);            // two minutes is the ceiling

    advance(1);
    await guard.check(makeInput());
    expect(store.resolveCalls).toEqual(["abigail", "abigail"]);
  });

  it("a rejecting store fails open — a verdict returns, logger.error fires, bands un-overlaid, NO cache write", async () => {
    const config = { ...DEFAULT_CONFIG, thresholdCacheTtlMs: 10_000 };
    const store = new FakeThresholdStore();
    store.failResolve = true;
    const { leg, seen } = ctxRecordingLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS));
    const { guard, errors } = harness({ legs: [leg], thresholds: store, config });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "redirect", leg: "embed-text" });   // the cascade ran — not the fail-open net
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("threshold resolve failed");
    expect(errors[0].meta).toMatchObject({ agent: "abigail", error: "threshold store down" });
    expect(seen[0].thresholds).toEqual(resolveThresholds(config, "abigail"));   // un-overlaid

    store.failResolve = false;
    await store.set("abigail", STORED);
    await guard.check(makeInput());                             // inside the window → nothing was cached
    expect(store.resolveCalls).toEqual(["abigail", "abigail"]); // re-queried
    expect(seen[1].thresholds).toMatchObject({ llmAllow: 0.9, llmBlock: 0.35 });
  });

  it("a row that deserializes to null reads as absent — un-overlaid, cached, and never the outer net's log", async () => {
    const config = { ...DEFAULT_CONFIG, thresholdCacheTtlMs: 10_000 };
    const store = new FakeThresholdStore();
    store.resolveNull = true;
    const { leg, seen } = ctxRecordingLeg("embed-text", decide(verdictOf("redirect", "embed-text"), EMBED_BANDS));
    const { guard, errors } = harness({ legs: [leg], thresholds: store, config });

    const verdict = await guard.check(makeInput());

    expect(verdict).toMatchObject({ action: "redirect", leg: "embed-text" });    // the cascade's verdict — not the net's fail-open allow
    expect(seen[0].thresholds).toEqual(resolveThresholds(config, "abigail"));    // nothing overlaid
    expect(errors).toHaveLength(0);   // no "topic guard failed open — allowing": a null row is an absence, not a failure

    await guard.check(makeInput());                                              // inside the window → the null row is remembered
    expect(store.resolveCalls).toEqual(["abigail"]);
    expect(seen[1].thresholds).toEqual(resolveThresholds(config, "abigail"));
  });

  it("no store wired → ctx.thresholds is the bare resolution (the port does not exist to call)", async () => {
    const config = { ...DEFAULT_CONFIG, thresholdsByAgent: { abigail: { tauPass: 0.7 } } };
    const { leg, seen } = ctxRecordingLeg("embed-text");
    const { guard } = harness({ legs: [leg], config });

    const verdict = await guard.check(makeInput());

    expect(seen[0].thresholds).toEqual(resolveThresholds(config, "abigail"));
    expect(seen[0].thresholds.tauPass).toBe(0.7);
    expect(verdict).toMatchObject({ action: "allow", leg: "orchestrator", flagged: true });
  });

  it("refreshThresholds() with no argument clears every entry", async () => {
    const store = new FakeThresholdStore(new Map([["abigail", STORED], ["other-agent", OTHER_STORED]]));
    const { leg, seen } = ctxRecordingLeg("embed-text");
    const { guard } = harness({ legs: [leg], thresholds: store, config: { thresholdCacheTtlMs: 10_000 } });

    await guard.check(makeInput());
    await guard.check(makeInput({ agent: "other-agent" }));
    expect(store.resolveCalls).toEqual(["abigail", "other-agent"]);

    guard.refreshThresholds();
    await guard.check(makeInput({ agent: "other-agent" }));
    await guard.check(makeInput());
    expect(store.resolveCalls).toEqual(["abigail", "other-agent", "other-agent", "abigail"]);
    expect(seen[2].thresholds).toMatchObject({ llmAllow: 0.85, llmBlock: 0.4 });
    expect(seen[3].thresholds).toMatchObject({ llmAllow: 0.9, llmBlock: 0.35 });
  });

  it("refreshThresholds(agent) drops only that agent's entry", async () => {
    const store = new FakeThresholdStore(new Map([["abigail", STORED], ["other-agent", OTHER_STORED]]));
    const { leg, seen } = ctxRecordingLeg("embed-text");
    const { guard } = harness({ legs: [leg], thresholds: store, config: { thresholdCacheTtlMs: 10_000 } });

    await guard.check(makeInput());
    await guard.check(makeInput({ agent: "other-agent" }));
    guard.refreshThresholds("other-agent");

    await guard.check(makeInput({ agent: "other-agent" }));     // re-queried
    await guard.check(makeInput());                             // still cached
    expect(store.resolveCalls).toEqual(["abigail", "other-agent", "other-agent"]);
    expect(seen[2].thresholds).toMatchObject({ llmAllow: 0.85, llmBlock: 0.4 });
    expect(seen[3].thresholds).toMatchObject({ llmAllow: 0.9, llmBlock: 0.35 });
  });
});

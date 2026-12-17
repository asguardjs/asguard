import { describe, expect, it, vi } from "vitest";
import { DriftTracker } from "../src/drift";
import { EmbedTextLeg } from "../src/legs/embed-text.leg";
import { createTopicGuard, type TopicGuardDeps } from "../src/orchestrator";
import {
  BLOCK_REASON, DEFAULT_CONFIG, REDIRECT_REASON,
  type AnchorRow, type AnchorStore, type BandFields, type DriftStore, type EmbeddingPort,
  type GuardInput, type GuardLeg, type GuardMode,
  type LegResult, type LoggerPort, type ModeStore, type TopicGuardConfig,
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

function makeInput(over: Partial<GuardInput> = {}): GuardInput & { agent: string } {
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
  const deps: TopicGuardDeps = { legs: opts.legs ?? [], drift, sink, modes, config, logger, now };
  return { guard: createTopicGuard(deps), store, modes, sink, errors, advance };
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

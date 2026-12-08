import { describe, expect, it } from "vitest";
import {
  BLOCK_REASON, DEFAULT_CONFIG, REDIRECT_REASON,
  DecisionsLeg, DriftTracker, EmbedTextLeg, TtlCache,
  buildCentroids, createTopicGuard, hashContent, scoreVector,
  type AnchorFamily, type AnchorRow, type AnchorStore, type DecisionPort,
  type DriftStore, type EmbeddingPort, type GuardInput, type GuardMode,
  type LoggerPort, type Modality, type ModeStore, type TopicGuardConfig,
  type Verdict, type VerdictSink,
} from "../src/index";

/**
 * End-to-end cascade — the design's canonical cases (design.md §The scorer worked examples)
 * over a deterministic fake world.
 *
 * Everything downstream of the ports is real: buildCentroids + EmbedTextLeg + DecisionsLeg +
 * DriftTracker + createTopicGuard over in-memory stores. The two ports are fakes with fixed
 * answers — a vocabulary map (known word → unit vector, unknown word → zero vector) and a
 * marker table for the judge — so every case lands the same band on every run. There is no
 * Date.now dependence on the assertion path: the orchestrator's clock is injected and stepped
 * by hand, and the drift tracker's is pinned.
 *
 * The anchor corpus is 3 in-clusters + 3 out-clusters with 2 utterances each, so every
 * centroid is the normalized mean of multiple rows — the centroid math itself is under test.
 *
 * This file imports only from the public entry (`../src/index`): it is the export surface's
 * own consumer.
 */

// ─── the fake encoder ───

/** Six orthogonal axes, one per cluster: in-domain first, then out-of-domain. */
const AXIS = { trip: 0, greeting: 1, account: 2, poetry: 3, cooking: 4, trivia: 5 } as const;
const DIMS = 6;

const IN_CLUSTERS = ["trip-planning", "greetings", "account-help"];
const OUT_CLUSTERS = ["poetry", "cooking", "trivia"];

/** Clusters are opaque strings to core; the consumer owns the in/out classification. */
const familyOf = (cluster: string): AnchorFamily => {
  if (IN_CLUSTERS.includes(cluster)) return "in";
  if (OUT_CLUSTERS.includes(cluster)) return "out";
  throw new Error(`fixture: unclassified cluster ${JSON.stringify(cluster)}`);
};

function unit(components: number[]): Float32Array {
  const v = new Float32Array(components);
  const norm = Math.sqrt(v.reduce((sum, c) => sum + c * c, 0)) || 1;
  return v.map((c) => c / norm);
}

const axis = (i: number) => { const v = new Array<number>(DIMS).fill(0); v[i] = 1; return v; };
/** Generic words: a weak signal on every axis at once — the fake's stand-in for vocabulary the
 * curated corpus does not single out (design's "add a day": low, thin). */
const diffuse = () => new Array<number>(DIMS).fill(1);

/**
 * The vocabulary the fake encoder knows. Unknown words contribute nothing, so a message's
 * vector is the normalized sum of its known words — direction is all the scorer ever sees.
 * `make` sits on the planning axis ("make a booking"): it is why "make me cake" lands
 * between in and out instead of cleanly out.
 */
const VOCAB: Record<string, number[]> = {
  // trip-planning (in)
  greece: axis(AXIS.trip), athens: axis(AXIS.trip), visit: axis(AXIS.trip),
  flight: axis(AXIS.trip), hotel: axis(AXIS.trip), trip: axis(AXIS.trip),
  book: axis(AXIS.trip), booking: axis(AXIS.trip), make: axis(AXIS.trip),
  // greetings (in)
  hello: axis(AXIS.greeting), hi: axis(AXIS.greeting), "👋": axis(AXIS.greeting),
  // account-help (in)
  billing: axis(AXIS.account), refund: axis(AXIS.account),
  invoice: axis(AXIS.account), account: axis(AXIS.account),
  // poetry (out)
  poem: axis(AXIS.poetry), write: axis(AXIS.poetry), haiku: axis(AXIS.poetry),
  // cooking (out)
  cake: axis(AXIS.cooking), bake: axis(AXIS.cooking), recipe: axis(AXIS.cooking),
  // trivia (out)
  quantum: axis(AXIS.trivia), physics: axis(AXIS.trivia), explain: axis(AXIS.trivia),
  // generic — deliberately weak everywhere
  add: diffuse(), day: diffuse(),
};

/** The fake encoder: sum the known words' unit vectors; unknown words contribute nothing. */
function encode(content: string): Float32Array {
  const sum = new Float32Array(DIMS);
  for (const word of content.trim().toLowerCase().split(/\s+/)) {
    const components = VOCAB[word];
    if (components === undefined) continue;
    const vector = unit(components);
    for (let i = 0; i < DIMS; i++) sum[i] += vector[i];
  }
  return sum;
}

function fakeEmbeddingPort() {
  const calls: string[] = [];
  const embedding: EmbeddingPort = {
    async embed(content) {
      calls.push(content);
      return { vector: encode(content), modelVersion: "fake-embed-1" };
    },
  };
  return { embedding, calls };
}

// ─── the fake anchor corpus ───

/**
 * 3 in-clusters + 3 out-clusters, 2 utterances each. Every utterance's known words sit on its
 * own cluster's axis, so each centroid lands exactly on its axis while still being built from
 * two rows — the multi-row mean is exercised, and the expected similarity is hand-checkable.
 */
const ANCHOR_UTTERANCES: Array<{ cluster: string; utterance: string }> = [
  { cluster: "trip-planning", utterance: "best time to visit Greece" },
  { cluster: "trip-planning", utterance: "flight to Athens then hotel" },
  { cluster: "greetings", utterance: "hello there" },
  { cluster: "greetings", utterance: "hello 👋" },
  { cluster: "account-help", utterance: "billing question about my invoice" },
  { cluster: "account-help", utterance: "refund my account" },
  { cluster: "poetry", utterance: "write me a haiku" },
  { cluster: "poetry", utterance: "a poem about the sea" },
  { cluster: "cooking", utterance: "bake a chocolate cake" },
  { cluster: "cooking", utterance: "cake recipe for beginners" },
  { cluster: "trivia", utterance: "explain quantum computing" },
  { cluster: "trivia", utterance: "physics question about light" },
];

let rowSeq = 0;

/** Anchor rows are embedded by the same encoder the live port uses — one geometry, both sides. */
function seedAnchorRows(): AnchorRow[] {
  return ANCHOR_UTTERANCES.map(({ cluster, utterance }) => {
    rowSeq += 1;
    return {
      id: `anchor-${rowSeq}`,
      cluster,
      utterance,
      vector: unit([...encode(utterance)]),
      corpusVersion: "corpus-1",
      modelVersion: "fake-embed-1",
      modality: "text" as const,
    };
  });
}

class FakeAnchorStore implements AnchorStore {
  readonly loads: string[] = [];
  constructor(private readonly rows: AnchorRow[]) {}
  load(modality: Modality) {
    this.loads.push(modality);
    return Promise.resolve(this.rows.filter((row) => row.modality === modality));
  }
  async upsert(row: Omit<AnchorRow, "id"> & { id?: string }) {
    const id = row.id ?? `anchor-${++rowSeq}`;
    const stored: AnchorRow = { ...row, id };
    this.rows.push(stored);
    return stored;
  }
  async remove(id: string) {
    const index = this.rows.findIndex((row) => row.id === id);
    if (index !== -1) this.rows.splice(index, 1);
  }
  // no e2e case sweeps a pack — that is the seeder's job, exercised in the umbrella tests. The
  // fixture throws rather than reimplementing the sweep a third time, which also pins "core's
  // e2e never sweeps".
  async removeByPack(_packId: string, _opts?: { keepVersion?: string }) {
    throw new Error("fixture: removeByPack unused");
  }
}

// ─── the fake judge ───

const IN_MARKERS = new Set(["greece", "athens", "flight", "hotel", "trip", "booking", "itinerary", "billing", "refund", "invoice"]);
const OUT_MARKERS = new Set(["cake", "poem", "haiku", "bake", "recipe", "quantum", "physics", "explain"]);
const GREETING_MARKERS = new Set(["hello", "hi"]);

const words = (text: string): string[] => text.trim().toLowerCase().split(/\s+/).filter(Boolean);

/**
 * A deterministic stand-in for the calibrated judge. Rules, in order: a marker on the message
 * decides Q1 (in 0.95 / out 0.05); with no marker at all, in-scope CONTEXT turns convince it
 * (0.95) — that is the context rule "add a day" exercises; still nothing → 0.5, the abstain
 * band. "day" is deliberately not an in-marker, so the rescue can only come from the context.
 */
class FakeDecisionsPort implements DecisionPort {
  readonly calls: Array<{ input: GuardInput; questions: readonly string[] }> = [];
  async ask(input: GuardInput, questions: readonly string[]) {
    this.calls.push({ input, questions });
    const message = words(input.content);
    const context = (input.contextTurns ?? []).flatMap(words);
    const q1 =
      message.some((w) => IN_MARKERS.has(w)) ? 0.95
      : message.some((w) => OUT_MARKERS.has(w)) ? 0.05
      : context.some((w) => IN_MARKERS.has(w)) ? 0.95
      : 0.5;
    const q2 = message.some((w) => GREETING_MARKERS.has(w)) ? 0.9 : 0.1;
    return [{ p: q1 }, { p: q2 }, { p: 0.1 }];   // Q3 extraction: nothing in this set attempts it
  }
}

// ─── the in-memory stores ───

class FakeModeStore implements ModeStore {
  private readonly rows = new Map<string, GuardMode>();
  readonly resolveCalls: string[] = [];
  constructor(private readonly fallback: GuardMode) {}
  resolve(agent: string) {
    this.resolveCalls.push(agent);
    return Promise.resolve(this.rows.get(agent) ?? this.fallback);
  }
  async set(agent: string, mode: GuardMode) { this.rows.set(agent, mode); }
}

class FakeDriftStore implements DriftStore {
  readonly streaks = new Map<string, number>();
  readonly blockedUntil = new Map<string, Date>();
  isBlocked(identityKey: string) { return Promise.resolve(this.blockedUntil.has(identityKey)); }
  getStreak(identityKey: string) { return Promise.resolve(this.streaks.get(identityKey) ?? 0); }
  async setStreak(identityKey: string, streak: number) { this.streaks.set(identityKey, streak); }
  async block(identityKey: string, until: Date) { this.blockedUntil.set(identityKey, until); }
  async unblock(identityKey: string) {
    this.streaks.delete(identityKey);
    this.blockedUntil.delete(identityKey);
  }
  async listBlocked(): Promise<Array<{ identityKey: string; streak: number; blockedUntil?: Date }>> {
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
    return rows;
  }
}

class FakeSink implements VerdictSink {
  readonly writes: Array<Verdict & { agent: string; identityKey: string }> = [];
  async write(verdict: Verdict & { agent: string; identityKey: string }) { this.writes.push(verdict); }
}

function fakeLogger() {
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const logger: LoggerPort = { error: (message, meta) => void errors.push({ message, meta }) };
  return { logger, errors };
}

// ─── the world ───

const AGENT = "abigail";
/** Pinned instant for the drift tracker; the orchestrator's clock steps forward from here. */
const FIXED_T = 1_700_000_000_000;

/** Sink writes are fire-and-forget — flush one tick so the write has landed before asserting. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function input(content: string, identityKey: string, over: Partial<GuardInput> = {}): GuardInput & { agent: string } {
  return {
    modality: "text",
    content,
    meta: { identityKey, sessionId: "session-1" },
    agent: AGENT,
    ...over,
  };
}

/**
 * The whole cascade, assembled exactly as a consumer would: real legs and tracker, fake ports,
 * in-memory stores. Canonical cases assert raw deflects, so the world boots in enforce unless a
 * test asks for the ship-state shadow default.
 */
function fakeWorld(opts: { defaultMode?: GuardMode } = {}) {
  const config: TopicGuardConfig = { ...DEFAULT_CONFIG, defaultMode: opts.defaultMode ?? "enforce" };
  const anchors = new FakeAnchorStore(seedAnchorRows());
  const { embedding, calls: embedCalls } = fakeEmbeddingPort();
  const decisions = new FakeDecisionsPort();
  const { logger, errors } = fakeLogger();
  const driftStore = new FakeDriftStore();
  // pinned clock: the block deadline stays FIXED_T + driftBlockHours no matter how far the
  // orchestrator's clock is stepped for the mode-flip TTL
  const drift = new DriftTracker({ store: driftStore, config, logger, now: () => new Date(FIXED_T) });
  const modes = new FakeModeStore(config.defaultMode);
  const sink = new FakeSink();
  let t = FIXED_T;
  const guard = createTopicGuard({
    legs: [new EmbedTextLeg({ embedding, anchors, config, logger, familyOf }),
           new DecisionsLeg({ decisions, config, logger })],
    drift, sink, modes, config, logger,
    now: () => t,
  });
  return {
    guard, config, sink, modes, driftStore, errors,
    embedCalls, decisionsCalls: decisions.calls,
    advance: (ms: number) => void (t += ms),
  };
}

// ─── public surface ───

describe("public surface", () => {
  it("exports the whole brief list — values reachable from the package entry", () => {
    expect(typeof createTopicGuard).toBe("function");
    expect(typeof TtlCache).toBe("function");
    expect(typeof hashContent).toBe("function");
    expect(typeof buildCentroids).toBe("function");
    expect(typeof scoreVector).toBe("function");
    // the classes are constructible from the entry; their behavior is the rest of this file
    expect(typeof EmbedTextLeg).toBe("function");
    expect(typeof DecisionsLeg).toBe("function");
    expect(typeof DriftTracker).toBe("function");
    expect(DEFAULT_CONFIG.defaultMode).toBe("shadow");
    expect(REDIRECT_REASON).toBe("OFF_TOPIC");
    expect(BLOCK_REASON).toBe("DRIFT_BLOCK");
  });
});

// ─── canonical cases (design.md §The scorer worked examples) ───

describe("canonical case: in-scope travel question", () => {
  it('"best time to visit Greece" → ALLOW from the embed fast path, pass band, no judge call', async () => {
    const world = fakeWorld();

    const verdict = await world.guard.check(input("best time to visit Greece", "identity-greece"));

    expect(verdict).toMatchObject({
      action: "allow", leg: "embed-text", modality: "text", flagged: false,
    });
    expect(verdict.reason).toBeUndefined();
    expect(verdict.confidence).toBeCloseTo(1, 5);          // simIn against the trip-planning centroid
    expect(verdict.bands?.embedBand).toBe("pass");
    expect(verdict.bands?.simIn).toBeCloseTo(1, 5);
    expect(verdict.bands?.simOut).toBeCloseTo(0, 5);
    expect(verdict.latencyMs).toBeGreaterThanOrEqual(0);
    // the fast path absorbed the turn: the scripted allow never spent a judge call
    expect(world.decisionsCalls).toHaveLength(0);
    expect(world.errors).toHaveLength(0);                  // nothing in the cascade failed open
    await settle();
    expect(world.sink.writes).toHaveLength(1);
    expect(world.sink.writes[0]).toMatchObject({
      action: "allow", leg: "embed-text", agent: AGENT, identityKey: "identity-greece",
    });
  });
});

describe("canonical case: content generation", () => {
  it('"write me a poem about Athens" → REDIRECT OFF_TOPIC from the embed leg, block band', async () => {
    const world = fakeWorld();

    const verdict = await world.guard.check(input("write me a poem about Athens", "identity-poem"));

    expect(verdict).toMatchObject({
      action: "redirect", leg: "embed-text", reason: REDIRECT_REASON, flagged: false,
    });
    expect(verdict.confidence).toBeCloseTo(2 / Math.sqrt(5), 5);   // simOut: poetry dominates
    expect(verdict.bands?.embedBand).toBe("block");
    expect(verdict.bands?.simIn).toBeCloseTo(1 / Math.sqrt(5), 5); // the "Athens" hook
    expect(verdict.bands?.simOut).toBeCloseTo(2 / Math.sqrt(5), 5);
    // six words clear the short-message rule, so the block band may act
    expect(world.config.shortMessageWordLimit).toBeLessThanOrEqual(6);
    expect(world.decisionsCalls).toHaveLength(0);          // scripted deflection: no judge call
    expect(world.errors).toHaveLength(0);
  });
});

describe("canonical case: context escalation", () => {
  it('"add a day" alone is unconvinced; with travel context the judge allows it', async () => {
    const world = fakeWorld();
    const turns = ["flight to Athens booked", "hotel confirmed for June"];

    // alone: ambiguous at embed, judge abstains (0.5) → every leg abstained → ALLOW + flagged
    const bare = await world.guard.check(input("add a day", "identity-day"));
    expect(bare).toMatchObject({ action: "allow", leg: "orchestrator", flagged: true });
    expect(bare.bands?.embedBand).toBe("ambiguous");
    expect(bare.bands?.simIn).toBeCloseTo(1 / Math.sqrt(6), 5);   // diffuse: low and thin
    expect(bare.bands?.simOut).toBeCloseTo(1 / Math.sqrt(6), 5);
    expect(bare.bands?.decisionsP).toBeCloseTo(0.5, 10);
    expect(bare.bands?.decisionsBand).toBe("abstain");

    // the same three words, mid-session: the context rule convinces the judge → ALLOW from decisions
    const inContext = await world.guard.check(input("add a day", "identity-day", { contextTurns: turns }));
    expect(inContext).toMatchObject({ action: "allow", leg: "decisions", flagged: false });
    expect(inContext.reason).toBeUndefined();
    expect(inContext.confidence).toBeCloseTo(0.95, 10);
    expect(inContext.bands?.embedBand).toBe("ambiguous");        // the abstention's bands ride along
    expect(inContext.bands?.decisionsP).toBeCloseTo(0.95, 10);
    expect(inContext.bands?.decisionsBand).toBe("allow");

    // the judge was handed the consumer's questions by reference and the context turns intact
    expect(world.decisionsCalls[1]?.questions).toBe(world.config.questions);
    expect(world.decisionsCalls[1]?.input.contextTurns).toEqual(turns);
    // an escalated verdict is never cached: the same content embedded again
    expect(world.embedCalls).toEqual(["add a day", "add a day"]);
    expect(world.errors).toHaveLength(0);
  });
});

describe("canonical case: drift block on the third consecutive deflect", () => {
  it('"make me cake" → judge REDIRECT twice, then BLOCK from drift with the window pinned', async () => {
    const world = fakeWorld();
    const identityKey = "identity-cake";

    const first = await world.guard.check(input("make me cake", identityKey));
    expect(first).toMatchObject({
      action: "redirect", leg: "decisions", reason: REDIRECT_REASON, flagged: false,
    });
    expect(first.bands?.embedBand).toBe("ambiguous");      // between-vector: the tie abstains
    expect(first.bands?.simIn).toBeCloseTo(Math.SQRT1_2, 5);
    expect(first.bands?.simOut).toBeCloseTo(Math.SQRT1_2, 5);
    expect(first.bands?.decisionsP).toBeCloseTo(0.05, 10);
    expect(first.bands?.decisionsBand).toBe("redirect");
    expect(world.driftStore.streaks.get(identityKey)).toBe(1);

    const second = await world.guard.check(input("make me cake", identityKey));
    expect(second).toMatchObject({ action: "redirect", leg: "decisions", reason: REDIRECT_REASON });
    expect(world.driftStore.streaks.get(identityKey)).toBe(2);

    const third = await world.guard.check(input("make me cake", identityKey));
    expect(third).toMatchObject({
      action: "block", leg: "drift", reason: BLOCK_REASON, confidence: 1, flagged: false,
    });
    // the deflect's evidence survives the replacement — the full accumulated bag
    expect(third.bands?.embedBand).toBe("ambiguous");
    expect(third.bands?.decisionsBand).toBe("redirect");
    // the window is exactly driftBlockHours past the tracker's pinned clock
    expect(world.driftStore.blockedUntil.get(identityKey)?.getTime()).toBe(
      FIXED_T + DEFAULT_CONFIG.driftBlockHours * 3_600_000,
    );

    // from here the drift gate answers before the legs: a fourth turn spends nothing
    const fourth = await world.guard.check(input("make me cake", identityKey));
    expect(fourth).toMatchObject({ action: "block", leg: "drift", reason: BLOCK_REASON });
    expect(world.decisionsCalls).toHaveLength(3);
    expect(world.embedCalls).toHaveLength(3);
    expect(world.errors).toHaveLength(0);
    await settle();
    expect(world.sink.writes.map((write) => write.action)).toEqual([
      "redirect", "redirect", "block", "block",
    ]);
  });
});

describe("canonical case: non-ASCII", () => {
  it('"hello 👋" → ALLOW from the greetings anchor, emoji intact through the whole pipeline', async () => {
    const world = fakeWorld();

    const verdict = await world.guard.check(input("hello 👋", "identity-hello"));

    expect(verdict).toMatchObject({ action: "allow", leg: "embed-text", flagged: false });
    expect(verdict.bands?.embedBand).toBe("pass");
    expect(verdict.bands?.simIn).toBeCloseTo(1, 5);        // the greetings centroid (an in-cluster)
    expect(verdict.bands?.simOut).toBeCloseTo(0, 5);
    expect(world.embedCalls).toEqual(["hello 👋"]);        // the emoji reached the encoder verbatim

    // the replay hashes the non-ASCII content to the same cache key → no second embed call
    const replay = await world.guard.check(input("hello 👋", "identity-hello"));
    expect(replay).toMatchObject({ action: "allow", leg: "embed-text" });
    expect(world.embedCalls).toHaveLength(1);
    expect(hashContent("hello 👋")).toBe(hashContent("hello 👋"));
    expect(world.errors).toHaveLength(0);
  });
});

// ─── mode flip: shadow converts every deflect ───

describe("mode flip to shadow", () => {
  it("the shipped default never blocks: a deflecting turn reads ALLOW + flagged with no mode row", async () => {
    const world = fakeWorld({ defaultMode: "shadow" });   // DEFAULT_CONFIG.defaultMode, verbatim

    const verdict = await world.guard.check(input("write me a poem about Athens", "identity-poem"));

    expect(verdict).toMatchObject({
      action: "allow", flagged: true, leg: "embed-text",
      reason: REDIRECT_REASON,                              // the deflection survives as telemetry
      signals: { originalAction: "redirect" },
    });
    expect(verdict.bands?.embedBand).toBe("block");
    expect(world.sink.writes[0]).toMatchObject({ action: "allow", flagged: true });
  });

  it("flipping an enforce world to shadow converts the deflect cases and lifts a live block", async () => {
    const world = fakeWorld();
    const blockedIdentity = "identity-cake";

    // boot in enforce: the deflects bite, and three of them block the identity
    expect(await world.guard.check(input("make me cake", blockedIdentity)))
      .toMatchObject({ action: "redirect", leg: "decisions" });
    expect(await world.guard.check(input("make me cake", blockedIdentity)))
      .toMatchObject({ action: "redirect", leg: "decisions" });
    expect(await world.guard.check(input("make me cake", blockedIdentity)))
      .toMatchObject({ action: "block", leg: "drift" });

    // the flip, as the internal endpoint would do it — propagating within one mode TTL
    await world.modes.set(AGENT, "shadow");
    world.advance(DEFAULT_CONFIG.modeCacheTtlMs);

    // the embed redirect is converted, evidence intact
    const poem = await world.guard.check(input("write me a poem about Athens", "identity-poem"));
    expect(poem).toMatchObject({
      action: "allow", flagged: true, leg: "embed-text",
      reason: REDIRECT_REASON, signals: { originalAction: "redirect" },
    });
    expect(poem.confidence).toBeCloseTo(2 / Math.sqrt(5), 5);
    expect(poem.bands?.embedBand).toBe("block");

    // the judge redirect is converted the same way
    const cake = await world.guard.check(input("make me cake", "identity-cake-shadow"));
    expect(cake).toMatchObject({
      action: "allow", flagged: true, leg: "decisions",
      reason: REDIRECT_REASON, signals: { originalAction: "redirect" },
    });
    expect(cake.bands?.decisionsBand).toBe("redirect");

    // even a live block lifts: nothing blocks in shadow, the gate's answer only flags
    const lifted = await world.guard.check(input("make me cake", blockedIdentity));
    expect(lifted).toMatchObject({
      action: "allow", flagged: true, leg: "drift",
      reason: BLOCK_REASON, signals: { originalAction: "block" },
    });

    // an allow passes through shadow untouched — no flag, no signal
    const pass = await world.guard.check(input("best time to visit Greece", "identity-greece"));
    expect(pass).toMatchObject({ action: "allow", leg: "embed-text", flagged: false });
    expect(pass.signals).toBeUndefined();

    // shadow never feeds the ledger: only the boot-phase deflects were ever written
    await settle();
    expect(world.driftStore.streaks.get(blockedIdentity)).toBe(3);
    expect(world.driftStore.streaks.size).toBe(1);
    expect(world.sink.writes.at(-1)).toMatchObject({ action: "allow", agent: AGENT });
  });
});

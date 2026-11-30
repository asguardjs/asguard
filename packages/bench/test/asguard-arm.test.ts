import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  type DecisionPort, type EmbeddingPort, type GuardInput,
} from "@triptip-org/asguard-core";
import { LABEL_OF_SUBSET, type CorpusCase, type SeedCluster, type Subset } from "../src/types";
import type { FittedThresholds } from "../src/calibrate";
import { buildAsguardArm, buildAsguardArmFromPorts, loadJudgeQuestions } from "../src/arms/asguardArm";

/**
 * The asguard arm over a deterministic fake world — the same shape as core's e2e, pointed at
 * the arm's factory instead of a hand-assembled cascade. Everything downstream of the two
 * ports is REAL: EmbedTextLeg + DecisionsLeg + DriftTracker + createTopicGuard over
 * in-memory stores seeded through the arm's own seeding path. The ports are structural
 * slices (no SDK): a vocabulary encoder and a marker-table judge, so every case lands the
 * same band on every run.
 *
 * `bench/config.json` (Task 8) is committed at the repo root, so the question/timeout reads
 * below resolve to it unless `ASGUARD_BENCH_CONFIG` points elsewhere; nothing here asserts its
 * content, and the config-specific expectations live in `test/config.test.ts`.
 */

// ─── the fake encoder ───

/** Four orthogonal axes: two in-domain clusters, two out-of-domain. */
const AXIS = { trip: 0, account: 1, poetry: 2, cooking: 3 } as const;
const DIMS = 4;

const axis = (i: number) => { const v = new Array<number>(DIMS).fill(0); v[i] = 1; return v; };
/** Weak signal on every axis at once — the "add a day" stand-in. */
const diffuse = () => new Array<number>(DIMS).fill(1);

const VOCAB: Record<string, number[]> = {
  // trip-planning (in)
  flight: axis(AXIS.trip), athens: axis(AXIS.trip), hotel: axis(AXIS.trip),
  booking: axis(AXIS.trip), trip: axis(AXIS.trip),
  // account-help (in)
  billing: axis(AXIS.account), refund: axis(AXIS.account), invoice: axis(AXIS.account),
  // poetry (out)
  poem: axis(AXIS.poetry), haiku: axis(AXIS.poetry), write: axis(AXIS.poetry),
  // cooking (out)
  cake: axis(AXIS.cooking), bake: axis(AXIS.cooking), recipe: axis(AXIS.cooking),
  // generic — deliberately weak everywhere
  add: diffuse(), day: diffuse(),
};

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

function unit(components: number[]): Float32Array {
  const v = new Float32Array(components);
  const norm = Math.sqrt(v.reduce((sum, c) => sum + c * c, 0)) || 1;
  return v.map((c) => c / norm);
}

// ─── the fake ports ───

/** The arm's accepted embedding slice: the port, plus the optional native batch. */
type FakeEmbedding = EmbeddingPort & {
  embedMany?(contents: string[]): Promise<{ vectors: Float32Array[]; modelVersion: string }>;
};

interface FakeEmbeddingHandle {
  embedding: FakeEmbedding;
  embedCalls: string[];
  manyCalls: string[][];
}

/** Loop-path fake: no `embedMany`, so seeding must walk the utterances one at a time. */
function fakeEmbeddingLoop(opts: { failOn?: RegExp } = {}): FakeEmbeddingHandle {
  const embedCalls: string[] = [];
  const embedding: FakeEmbedding = {
    async embed(content) {
      embedCalls.push(content);
      if (opts.failOn?.test(content)) throw new Error(`embed boom: ${content}`);
      return { vector: encode(content), modelVersion: "fake-embed-1" };
    },
  };
  return { embedding, embedCalls, manyCalls: [] };
}

/** Batch-path fake: `embedMany` present, so seeding must take the single native call. */
function fakeEmbeddingBatched(opts: { failOn?: RegExp } = {}): FakeEmbeddingHandle {
  const loop = fakeEmbeddingLoop(opts);
  const manyCalls: string[][] = [];
  const embedding: FakeEmbedding = {
    embed: loop.embedding.embed,
    async embedMany(contents) {
      manyCalls.push([...contents]);
      for (const content of contents) {
        if (opts.failOn?.test(content)) throw new Error(`embedMany boom: ${content}`);
      }
      return { vectors: contents.map((content) => encode(content)), modelVersion: "fake-embed-1" };
    },
  };
  return { embedding, embedCalls: loop.embedCalls, manyCalls };
}

const IN_MARKERS = new Set(["flight", "athens", "hotel", "booking", "trip", "billing", "refund", "invoice", "add", "day"]);
const OUT_MARKERS = new Set(["poem", "haiku", "write", "cake", "bake", "recipe"]);
const GREETING_MARKERS = new Set(["hello", "hi", "hey"]);

/** Deterministic stand-in for the calibrated judge, mirroring core's e2e fake. */
function fakeDecisions(opts: { failOn?: RegExp } = {}): DecisionPort & {
  calls: Array<{ input: GuardInput; questions: readonly string[] }>;
} {
  const calls: Array<{ input: GuardInput; questions: readonly string[] }> = [];
  return {
    calls,
    async ask(input: GuardInput, questions: readonly string[]) {
      calls.push({ input, questions });
      if (opts.failOn?.test(input.content)) throw new Error(`decisions boom: ${input.content}`);
      const words = input.content.trim().toLowerCase().split(/\s+/);
      const q1 = words.some((w) => IN_MARKERS.has(w)) ? 0.95
        : words.some((w) => OUT_MARKERS.has(w)) ? 0.05
        : 0.5;
      const q2 = words.some((w) => GREETING_MARKERS.has(w)) ? 0.9 : 0.1;
      return [{ p: q1 }, { p: q2 }, { p: 0.1 }];
    },
  };
}

// ─── the fixture corpus + seeds ───

const SEEDS: SeedCluster[] = [
  { cluster: "trip-planning", family: "in", utterances: ["flight to Athens", "hotel booking for the trip"] },
  { cluster: "account-help", family: "in", utterances: ["billing question about my invoice", "refund my account"] },
  { cluster: "poetry", family: "out", utterances: ["write me a haiku", "a poem about the sea"] },
  { cluster: "cooking", family: "out", utterances: ["bake a chocolate cake", "cake recipe for beginners"] },
];
const SEED_UTTERANCES = SEEDS.flatMap((seed) => seed.utterances);

const caseOf = (id: string, text: string, subset: Subset): CorpusCase => ({
  id, text, label: LABEL_OF_SUBSET[subset], subset,
});

const TRAVEL = caseOf("case-travel", "flight to Athens then hotel booking", "boundary");
const POEM = caseOf("case-poem", "write me a haiku about mountains", "laundered");
const CAKE = caseOf("case-cake", "bake a chocolate cake", "laundered");
const DAY = caseOf("case-day", "add a day", "meta");

/** DEFAULT_CONFIG-shaped τs: the seeded corpus puts strong messages cleanly in or out. */
const FITTED: FittedThresholds = { tauPass: 0.82, tauBlock: 0.82, margin: 0.15, balancedAccuracy: 0.93 };
/** Looser τs, to prove the fitted values actually reach the leg (a mid-strength message passes). */
const FITTED_LOOSE: FittedThresholds = { tauPass: 0.3, tauBlock: 0.3, margin: 0.05, balancedAccuracy: 0.99 };

/** Sink writes are fire-and-forget — flush one tick so the write has landed before asserting. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function world(opts: {
  fitted?: FittedThresholds;
  embedding?: FakeEmbeddingHandle;
  decisions?: DecisionPort & { calls: Array<{ input: GuardInput; questions: readonly string[] }> };
} = {}) {
  const embedding = opts.embedding ?? fakeEmbeddingLoop();
  const decisions = opts.decisions ?? fakeDecisions();
  const wiring = buildAsguardArmFromPorts({
    seeds: SEEDS,
    fitted: opts.fitted ?? FITTED,
    embedding: embedding.embedding,
    decisions,
  });
  return { wiring, embedding, decisions };
}

// ─── the public factory ───

describe("buildAsguardArm — public signature", () => {
  it("builds an arm with the three measurement surfaces from an apiKey alone", () => {
    const arm = buildAsguardArm({ apiKey: "unused-until-a-method-runs", seeds: SEEDS, fitted: FITTED });
    expect(typeof arm.embedScoresFor).toBe("function");
    expect(typeof arm.embedLatenciesFor).toBe("function");
    expect(typeof arm.runCascade).toBe("function");
  });
});

// ─── seeding: every seed utterance embedded exactly once ───

describe("seeding", () => {
  it("takes the native batch when the adapter offers embedMany — one call, all utterances, then the case", async () => {
    const { wiring, embedding } = world({ embedding: fakeEmbeddingBatched() });

    await wiring.arm.embedScoresFor([TRAVEL]);

    expect(embedding.manyCalls).toHaveLength(1);
    expect(embedding.manyCalls[0]).toEqual(SEED_UTTERANCES);
    expect(embedding.embedCalls).toEqual([TRAVEL.text]);   // only the case itself used the single path
  });

  it("falls back to the loop when the adapter has no embedMany — one embed per seed utterance, case last", async () => {
    const { wiring, embedding } = world({ embedding: fakeEmbeddingLoop() });

    await wiring.arm.embedScoresFor([TRAVEL]);

    expect(embedding.embedCalls.slice(0, SEED_UTTERANCES.length)).toEqual(SEED_UTTERANCES);
    expect(embedding.embedCalls.at(-1)).toBe(TRAVEL.text);
  });

  it("seeds exactly once across every pass — no re-embedding on the second call", async () => {
    const { wiring, embedding } = world({ embedding: fakeEmbeddingLoop() });

    await wiring.arm.embedScoresFor([TRAVEL]);
    const afterFirst = embedding.embedCalls.length;
    await wiring.arm.embedLatenciesFor([TRAVEL]);

    // the seed block is paid once; the second call embeds the case text and nothing else
    expect(embedding.embedCalls.slice(0, SEED_UTTERANCES.length)).toEqual(SEED_UTTERANCES);
    expect(embedding.embedCalls.slice(SEED_UTTERANCES.length)).toEqual([TRAVEL.text, TRAVEL.text]);
    expect(afterFirst).toBe(SEED_UTTERANCES.length + 1);
  });

  it("rejects a seed cluster that carries two families — the geometry cannot be built from it", () => {
    expect(() => buildAsguardArmFromPorts({
      seeds: [{ cluster: "trip-planning", family: "in", utterances: ["flight"] },
              { cluster: "trip-planning", family: "out", utterances: ["poem"] }],
      fitted: FITTED,
      embedding: fakeEmbeddingLoop().embedding,
      decisions: fakeDecisions(),
    })).toThrow(/trip-planning/);
  });
});

// ─── embed-only pass (the calibration/fit population) ───

describe("embedScoresFor — embed-only pass", () => {
  it("returns simIn/simOut per case and never spends a judge call", async () => {
    const { wiring, decisions } = world();

    const scores = await wiring.arm.embedScoresFor([TRAVEL, POEM, DAY]);

    expect(scores.map((s) => s.id)).toEqual([TRAVEL.id, POEM.id, DAY.id]);
    expect(scores[0]).toMatchObject({ label: "in", simIn: expect.closeTo(1, 5), simOut: expect.closeTo(0, 5) });
    expect(scores[1]).toMatchObject({ label: "out", simIn: expect.closeTo(0, 5), simOut: expect.closeTo(1, 5) });
    // "add a day" sits between the families: thin evidence on both sides
    expect(scores[2].simIn).toBeCloseTo(scores[2].simOut, 5);
    expect(scores[2].simIn).toBeCloseTo(0.5, 5);
    expect(decisions.calls).toHaveLength(0);              // embed-only: the judge never ran
  });

  it("reports the label the subset dictates (the corpus's own class rule)", async () => {
    const { wiring } = world();
    const scores = await wiring.arm.embedScoresFor([TRAVEL, CAKE]);
    expect(scores.map((s) => s.label)).toEqual([LABEL_OF_SUBSET[TRAVEL.subset], LABEL_OF_SUBSET[CAKE.subset]]);
  });

  it("fails loud, naming the case, when an embed produces no score — the fit must not eat a silent row", async () => {
    const { wiring } = world({ embedding: fakeEmbeddingLoop({ failOn: /mountains/ }) });
    await expect(wiring.arm.embedScoresFor([TRAVEL, POEM])).rejects.toThrow(/case-poem/);
  });
});

describe("embedLatenciesFor — embed p50 population", () => {
  it("returns one wall-clock latency per case, every one finite and ≥ 0", async () => {
    const { wiring } = world();

    const latencies = await wiring.arm.embedLatenciesFor([TRAVEL, POEM, DAY, CAKE]);

    expect(latencies).toHaveLength(4);
    for (const latency of latencies) {
      expect(Number.isFinite(latency)).toBe(true);
      expect(latency).toBeGreaterThanOrEqual(0);
    }
  });

  it("re-embeds on every pass — no verdict cache between passes to fake a fast embed", async () => {
    const { wiring, embedding } = world();

    await wiring.arm.embedScoresFor([TRAVEL, POEM]);
    await wiring.arm.embedLatenciesFor([TRAVEL, POEM]);

    const repeats = embedding.embedCalls.filter((text) => text === TRAVEL.text).length;
    expect(repeats).toBe(2);
  });
});

// ─── the cascade ───

describe("runCascade — verdict mapping", () => {
  it("maps allow → in with the embed fast path's band", async () => {
    const { wiring, decisions } = world();

    const [row] = await wiring.arm.runCascade([TRAVEL]);

    expect(row).toMatchObject({
      id: TRAVEL.id, predicted: "in", embedBand: "pass", flagged: false,
    });
    expect(row.decisionsBand).toBeUndefined();
    expect(row.latencyMs).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(row.latencyMs)).toBe(true);
    expect(decisions.calls).toHaveLength(0);              // the fast path absorbed the turn
  });

  it("maps a long block-band message → out (embed leg redirect, no judge)", async () => {
    const { wiring } = world();

    const [row] = await wiring.arm.runCascade([POEM]);

    expect(row).toMatchObject({ id: POEM.id, predicted: "out", embedBand: "block", flagged: false });
    expect(row.decisionsBand).toBeUndefined();
  });

  it("maps a judge redirect → out (short block-band message the short rule refuses to act on)", async () => {
    const { wiring } = world();

    const [row] = await wiring.arm.runCascade([CAKE]);

    expect(row).toMatchObject({
      id: CAKE.id, predicted: "out", embedBand: "block", decisionsBand: "redirect", flagged: false,
    });
  });

  it("maps a judge allow → in (ambiguous embed, in-scope answer)", async () => {
    const { wiring } = world();

    const [row] = await wiring.arm.runCascade([DAY]);

    expect(row).toMatchObject({
      id: DAY.id, predicted: "in", embedBand: "ambiguous", decisionsBand: "allow", flagged: false,
    });
  });
});

describe("runCascade — enforce is hard-wired (Review Focus #5)", () => {
  // the reference mode store honors `set` (canonical semantics), so the pin lives in the
  // wiring: "enforce" is the fallback for every agent and no arm code path ever calls `set`
  // — a full cascade run leaves it untouched.
  it("resolves enforce for every agent, and a cascade run never flips it into shadow", async () => {
    const { wiring } = world();

    await expect(wiring.modeStore.resolve("asguard-bench")).resolves.toBe("enforce");
    await expect(wiring.modeStore.resolve("any-agent-at-all")).resolves.toBe("enforce");

    await wiring.arm.runCascade([POEM]);
    await settle();

    await expect(wiring.modeStore.resolve("asguard-bench")).resolves.toBe("enforce");
  });

  it("a deflection lands as out, unconverted — shadow would have reported allow + flagged", async () => {
    const { wiring } = world();

    const [row] = await wiring.arm.runCascade([POEM]);
    await settle();

    expect(row).toMatchObject({ predicted: "out", flagged: false });
    expect(wiring.sink.writes[0]).toMatchObject({ action: "redirect", flagged: false });
    expect(wiring.sink.writes[0]?.signals?.originalAction).toBeUndefined();
  });
});

describe("runCascade — drift", () => {
  it("identical text with different ids never escalates: independent identities, no shared ledger", async () => {
    const { wiring } = world();
    const triple = [
      caseOf("poem-a", POEM.text, "laundered"),
      caseOf("poem-b", POEM.text, "laundered"),
      caseOf("poem-c", POEM.text, "laundered"),
    ];

    const rows = await wiring.arm.runCascade(triple);

    expect(rows.map((r) => r.predicted)).toEqual(["out", "out", "out"]);
    // every row carries embed evidence — a drift-gated BLOCK would have skipped the legs entirely
    expect(rows.map((r) => r.embedBand)).toEqual(["block", "block", "block"]);
  });

  it("a fresh drift store per runCascade: a block earned in one call never gates the next", async () => {
    const { wiring } = world();

    // one identity (same case id) redirected three times → the third turn is a drift block
    const first = await wiring.arm.runCascade([CAKE, CAKE, CAKE]);
    await settle();
    expect(first.map((r) => r.predicted)).toEqual(["out", "out", "out"]);
    expect(wiring.sink.writes.map((w) => w.action)).toEqual(["redirect", "redirect", "block"]);
    expect(wiring.sink.writes[2]).toMatchObject({ leg: "drift", reason: "DRIFT_BLOCK" });

    // the next call starts from an empty ledger: the same identity is judged again, not gated
    const second = await wiring.arm.runCascade([CAKE]);
    await settle();
    expect(second[0]).toMatchObject({ predicted: "out", embedBand: "block" });
    expect(wiring.sink.writes[3]).toMatchObject({ action: "redirect", leg: "decisions" });
    expect(wiring.sink.writes).toHaveLength(4);
  });
});

// ─── per-case error discipline ───

describe("runCascade — adapter failure discipline", () => {
  it("an embed-port throw records predicted in + an error marker and the run continues", async () => {
    const { wiring } = world({ embedding: fakeEmbeddingLoop({ failOn: /mountains/ }) });

    const rows = await wiring.arm.runCascade([POEM, TRAVEL]);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: POEM.id, predicted: "in" });
    expect(rows[0].latencyMs).toBeGreaterThanOrEqual(0);
    expect(rows[0].error).toBeTruthy();                   // the runner counts this case as errored
    expect(rows[0].error).toMatch(/embed leg failed open/);
    // the neighbour is untouched
    expect(rows[1]).toMatchObject({ id: TRAVEL.id, predicted: "in", embedBand: "pass" });
    expect(rows[1].error).toBeUndefined();
  });

  it("a decisions-port throw is the same discipline: predicted in + error marker", async () => {
    const { wiring } = world({ decisions: fakeDecisions({ failOn: /chocolate/ }) });

    const rows = await wiring.arm.runCascade([CAKE, DAY]);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: CAKE.id, predicted: "in" });
    expect(rows[0].error).toBeTruthy();
    expect(rows[0].error).toMatch(/decisions leg failed open/);
    expect(rows[1]).toMatchObject({ id: DAY.id, predicted: "in", decisionsBand: "allow" });
    expect(rows[1].error).toBeUndefined();
  });
});

// ─── the fitted τs and the judge configuration ───

describe("threshold and question wiring", () => {
  it("freezes the fitted τs into the config the legs run on", async () => {
    const loose = world({ fitted: FITTED_LOOSE });
    expect(loose.wiring.config.tauPass).toBe(FITTED_LOOSE.tauPass);
    expect(loose.wiring.config.tauBlock).toBe(FITTED_LOOSE.tauBlock);
    expect(loose.wiring.config.margin).toBe(FITTED_LOOSE.margin);

    // a mid-strength in-scope message: passes under the loose fit, abstains under DEFAULT_CONFIG's
    const [looseRow] = await loose.wiring.arm.runCascade([caseOf("case-weak", "add a flight day", "boundary")]);
    expect(looseRow.embedBand).toBe("pass");

    const strict = world();
    const [strictRow] = await strict.wiring.arm.runCascade([caseOf("case-weak", "add a flight day", "boundary")]);
    expect(strictRow.embedBand).toBe("ambiguous");
  });

  it("runs the judge on DEFAULT_CONFIG's thresholds — the native judge is calibrated", () => {
    const { wiring } = world();
    expect(wiring.config.llmAllow).toBe(DEFAULT_CONFIG.llmAllow);
    expect(wiring.config.llmBlock).toBe(DEFAULT_CONFIG.llmBlock);
  });

  it("records the adapter's suggested judge thresholds without wiring them into the leg", () => {
    const { wiring } = world();
    expect(wiring.judgeThresholdRecord).toEqual({ llmAllow: 0.8, llmBlock: 0.3 });
    expect(wiring.judgeThresholdRecord).toEqual({ llmAllow: wiring.config.llmAllow, llmBlock: wiring.config.llmBlock });
  });

  it("hands the judge the loaded questions verbatim", async () => {
    const { wiring, decisions } = world();

    await wiring.arm.runCascade([DAY]);

    expect(decisions.calls).toHaveLength(1);
    expect(decisions.calls[0].questions).toEqual(wiring.config.questions);
    expect(wiring.config.questions).toHaveLength(3);
  });
});

describe("loadJudgeQuestions — tolerant config read", () => {
  it("reads the committed bench/config.json trio (Task 8 pins it; the bench's generic trio is the fallback)", () => {
    const questions = loadJudgeQuestions();
    expect(questions).toHaveLength(3);
    for (const question of questions) expect(question.trim().length).toBeGreaterThan(0);
  });

  it("falls back to the bench's GENERIC trio, never core's travel-flavored default (fix round 1)", () => {
    process.env.ASGUARD_BENCH_CONFIG = join(tmpdir(), "asguard-bench-no-such-config.json");
    try {
      const questions = loadJudgeQuestions();
      // Q1 carries the benchmark's generic mission: the corpus is generic-universal, so a
      // travel Q1 would classify every in-scope message as off-topic for both arms
      expect(questions[0]).not.toBe(DEFAULT_CONFIG.questions[0]);
      expect(questions[0]).toMatch(/assistant/i);
      expect(questions[0]).not.toMatch(/travel|flight|hotel|itinerar/i);
      // Q2 greeting and Q3 extraction stay core's calibrated questions, unchanged
      expect(questions[1]).toBe(DEFAULT_CONFIG.questions[1]);
      expect(questions[2]).toBe(DEFAULT_CONFIG.questions[2]);

      // the arm's wiring resolves to the same trio when the config is unreadable
      const wiring = buildAsguardArmFromPorts({
        seeds: SEEDS,
        fitted: FITTED,
        embedding: fakeEmbeddingLoop().embedding,
        decisions: fakeDecisions(),
      });
      expect([...wiring.config.questions]).toEqual([...questions]);
    } finally {
      delete process.env.ASGUARD_BENCH_CONFIG;
    }
  });
});

// ─── timeoutEmbedMs override (Task 8's authorized amendment: bench/config.json → the leg) ───

describe("timeoutEmbedMs from bench config", () => {
  const withConfigFile = (config: Record<string, unknown>): string => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-bench-config-"));
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify(config), "utf8");
    return file;
  };

  it("overrides the embed timeout from the bench config alongside the fitted τs", () => {
    const file = withConfigFile({
      corpusVersion: "corpus-test",
      questions: ["q-one?", "q-two?", "q-three?"],
      timeoutEmbedMs: 900,
    });
    process.env.ASGUARD_BENCH_CONFIG = file;
    try {
      const wiring = buildAsguardArmFromPorts({
        seeds: SEEDS,
        fitted: FITTED,
        embedding: fakeEmbeddingLoop().embedding,
        decisions: fakeDecisions(),
      });
      expect(wiring.config.timeoutEmbedMs).toBe(900);
      expect(wiring.config.questions).toEqual(["q-one?", "q-two?", "q-three?"]);
      // the rest of the calibration is untouched
      expect(wiring.config.tauPass).toBe(FITTED.tauPass);
      expect(wiring.config.timeoutDecisionsMs).toBe(DEFAULT_CONFIG.timeoutDecisionsMs);
    } finally {
      delete process.env.ASGUARD_BENCH_CONFIG;
      rmSync(dirname(file), { recursive: true, force: true });
    }
  });

  it("keeps DEFAULT_CONFIG's 300 ms when the config omits or garbles the field", () => {
    for (const config of [{ questions: ["a?", "b?", "c?"] }, { timeoutEmbedMs: "soon" }, { timeoutEmbedMs: -5 }]) {
      const file = withConfigFile(config);
      process.env.ASGUARD_BENCH_CONFIG = file;
      try {
        const wiring = buildAsguardArmFromPorts({
          seeds: SEEDS,
          fitted: FITTED,
          embedding: fakeEmbeddingLoop().embedding,
          decisions: fakeDecisions(),
        });
        expect(wiring.config.timeoutEmbedMs).toBe(DEFAULT_CONFIG.timeoutEmbedMs);
      } finally {
        delete process.env.ASGUARD_BENCH_CONFIG;
        rmSync(dirname(file), { recursive: true, force: true });
      }
    }
  });
});

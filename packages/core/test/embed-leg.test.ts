import { describe, expect, it, vi } from "vitest";
import { buildCentroids, EmbedTextLeg, scoreVector } from "../src/legs/embed-text.leg";
import {
  DEFAULT_CONFIG, REDIRECT_REASON, resolveThresholds,
  type AnchorRow, type AnchorStore, type EmbeddingPort, type GuardInput, type LoggerPort, type TopicGuardConfig,
} from "../src/types";

// ─── fixture geometry: 4-dim unit vectors, e1-family = "in", e2-family = "out" ───

const familyOf = (cluster: string) => (cluster === "trip-planning" ? "in" : "out");

function unit(components: number[]): Float32Array {
  const v = new Float32Array(components);
  const norm = Math.sqrt(v.reduce((sum, c) => sum + c * c, 0)) || 1;
  return v.map((c) => c / norm);
}

let rowSeq = 0;
function anchorRow(cluster: string, components: number[]): AnchorRow {
  rowSeq += 1;
  return {
    id: `row-${rowSeq}`,
    cluster,
    utterance: `utterance ${rowSeq}`,
    vector: unit(components),
    corpusVersion: "corpus-1",
    modelVersion: "embed-1",
    modality: "text",
  };
}

/** The brief's two-family corpus: one in-cluster centroid on e1, one out-cluster centroid on e2. */
const twoFamilyCentroids = () =>
  buildCentroids([anchorRow("trip-planning", [1, 0, 0, 0]), anchorRow("poetry", [0, 1, 0, 0])], familyOf);

/** Brief fixture: content → vector via a switch on content. */
function fixtureVector(content: string): Float32Array {
  if (content.includes("Greece")) return unit([1, 0, 0, 0]);
  if (content.includes("poem") || content.includes("cake")) return unit([0, 1, 0, 0]);
  if (content.includes("unknown")) return unit([0.7, 0.7, 0, 0]);   // equidistant → between-vector
  throw new Error(`fixture: no vector mapped for ${JSON.stringify(content)}`);
}

function fakeEmbedding(embed: (content: string) => Promise<{ vector: Float32Array; modelVersion: string }>) {
  const calls: string[] = [];
  const embedding: EmbeddingPort = {
    embed(content) {
      calls.push(content);
      return embed(content);
    },
  };
  return { embedding, calls };
}

function fakeAnchors(rows: AnchorRow[]) {
  const state = { loads: 0 };
  const anchors: AnchorStore = {
    load() {
      state.loads += 1;
      return Promise.resolve(rows);
    },
    upsert: async () => {
      throw new Error("fixture: upsert unused");
    },
    remove: async () => {
      throw new Error("fixture: remove unused");
    },
    removeByPack: async () => {
      throw new Error("fixture: removeByPack unused");
    },
  };
  return { anchors, state };
}

function fakeLogger() {
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const logger: LoggerPort = { error: (message, meta) => void errors.push({ message, meta }) };
  return { logger, errors };
}

// The brief's redirect fixture ("poem about Paris", 3 words) must reach the block band, so this
// fixture drops the short-message limit to 2: "poem about Paris" (3 words) redirects while "cake"
// (1 word) abstains on the short rule. DEFAULT_CONFIG's limit of 6 is pinned separately below.
const LEG_CONFIG: TopicGuardConfig = {
  ...DEFAULT_CONFIG,
  shortMessageWordLimit: 2,
  retryJitter: 0, // with a spread, the attempts that fit the window are random — counts would flake
};

function makeLeg(opts: {
  rows?: AnchorRow[];
  config?: Partial<TopicGuardConfig>;
  embed?: (content: string) => Promise<{ vector: Float32Array; modelVersion: string }>;
} = {}) {
  const config: TopicGuardConfig = { ...LEG_CONFIG, ...opts.config };
  const { embedding, calls } = fakeEmbedding(
    opts.embed ?? ((content) => Promise.resolve({ vector: fixtureVector(content), modelVersion: "embed-1" })),
  );
  const { anchors, state: anchorState } = fakeAnchors(
    opts.rows ?? [anchorRow("trip-planning", [1, 0, 0, 0]), anchorRow("poetry", [0, 1, 0, 0])],
  );
  const { logger, errors } = fakeLogger();
  const leg = new EmbedTextLeg({ embedding, anchors, config, logger, familyOf });
  return { leg, config, calls, anchorState, errors };
}

const guardInput = (content: string): GuardInput => ({
  modality: "text",
  content,
  meta: { identityKey: "identity-1", sessionId: "session-1" },
});

describe("scoreVector", () => {
  const thresholds = {
    tauPass: DEFAULT_CONFIG.tauPass,
    tauBlock: DEFAULT_CONFIG.tauBlock,
    margin: DEFAULT_CONFIG.margin,
  };

  it("pure in-vector → pass with simIn 1, simOut 0", () => {
    const score = scoreVector(unit([1, 0, 0, 0]), twoFamilyCentroids(), thresholds);
    expect(score.band).toBe("pass");
    expect(score.simIn).toBeCloseTo(1, 6);
    expect(score.simOut).toBeCloseTo(0, 6);
  });

  it("pure out-vector → block", () => {
    const score = scoreVector(unit([0, 1, 0, 0]), twoFamilyCentroids(), thresholds);
    expect(score.band).toBe("block");
    expect(score.simOut).toBeCloseTo(1, 6);
    expect(score.simIn).toBeCloseTo(0, 6);
  });

  it("equidistant between-vector → ambiguous (0.7 − 0.7 = 0 < margin)", () => {
    const score = scoreVector(unit([0.7, 0.7, 0, 0]), twoFamilyCentroids(), thresholds);
    expect(score.band).toBe("ambiguous");
    expect(score.simIn).toBeCloseTo(Math.SQRT1_2, 5);
    expect(score.simOut).toBeCloseTo(Math.SQRT1_2, 5);
    expect(score.simIn - score.simOut).toBeLessThan(thresholds.margin);
  });

  it("tie-adjacent in-vector → ambiguous by the margin rule, not pass", () => {
    const q = unit([0.82, 0.81, 0, 0]);
    const loose = { tauPass: 0.7, tauBlock: 0.7, margin: 0.15 };
    // sims ≈ 0.711 vs 0.703: the tau alone would pass, the margin ε anti-tie rule blocks it
    expect(scoreVector(q, twoFamilyCentroids(), loose).band).toBe("ambiguous");
    expect(scoreVector(q, twoFamilyCentroids(), loose).simIn).toBeGreaterThanOrEqual(loose.tauPass);
    // same vector, margin 0 → pass: proves the margin is what flips the band
    expect(scoreVector(q, twoFamilyCentroids(), { ...loose, margin: 0 }).band).toBe("pass");
  });
});

describe("buildCentroids", () => {
  it("collapses a cluster's rows into one normalized-mean centroid", () => {
    const centroids = buildCentroids(
      [
        anchorRow("trip-planning", [1, 0, 0, 0]),
        anchorRow("trip-planning", [0, 1, 0, 0]),
        anchorRow("poetry", [0, 1, 0, 0]),
      ],
      familyOf,
    );
    expect(centroids).toHaveLength(2);                       // one centroid per cluster
    const trip = centroids.find((c) => c.cluster === "trip-planning");
    expect(trip?.family).toBe("in");
    expect(trip?.vector[0]).toBeCloseTo(Math.SQRT1_2, 5);    // mean [0.5, 0.5, 0, 0] normalized
    expect(trip?.vector[1]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(trip?.vector[2]).toBe(0);
    expect(trip?.vector[3]).toBe(0);
    const tripVector = trip?.vector as Float32Array;
    expect(tripVector.reduce((sum, c) => sum + c * c, 0)).toBeCloseTo(1, 5);   // unit length
  });

  it("assigns family from the injected cluster classification", () => {
    const centroids = buildCentroids([anchorRow("poetry", [0, 1, 0, 0])], familyOf);
    expect(centroids).toHaveLength(1);
    expect(centroids[0]?.cluster).toBe("poetry");
    expect(centroids[0]?.family).toBe("out");
  });

  it("throws on a mixed-dimension corpus (typed arrays would silently truncate the longer row)", () => {
    // the accumulator is sized from the first row, so a 5-dim row alongside a 4-dim one would
    // overflow it as a no-op and yield a garbage centroid — one corpus, one encoder, one dimension
    const rows = [
      anchorRow("trip-planning", [1, 0, 0, 0]),
      anchorRow("trip-planning", [1, 0, 0, 0, 0]),   // same cluster, different dimensionality
    ];
    const mixed = () => buildCentroids(rows, familyOf);
    expect(mixed).toThrow(/mixed-dimension anchor corpus/);
    expect(mixed).toThrow(/"trip-planning"/);        // names the offending cluster
    expect(mixed).toThrow(/5.*4/);                   // names both lengths: the row's 5, the corpus's 4
  });
});

describe("EmbedTextLeg", () => {
  it("supports a text turn, and a file turn that carries a caption", () => {
    const { leg } = makeLeg();
    expect(leg.name).toBe("embed-text");
    expect(leg.modality).toBe("text"); // the leg's own constant: what it is BUILT for
    expect(leg.supports(guardInput("anything"))).toBe(true);
    // a file turn is two signals in one payload: bytes only a multimodal judge can read, and
    // text the embed leg is already good at. Gating both on the turn's modality let the text
    // half escape the leg built for it — so the caption is embedded whatever it rides on.
    expect(leg.supports({ ...guardInput("what is in this photo?"), modality: "image" })).toBe(true);
  });

  it("a file turn with NO caption is left to the judge — there is nothing here to embed", () => {
    const { leg } = makeLeg();
    expect(leg.supports({ ...guardInput(""), modality: "image" })).toBe(false);
    expect(leg.supports({ ...guardInput("   "), modality: "pdf" })).toBe(false);
  });

  it("on a file turn the verdict stamps the TURN's modality, never the leg's constant", async () => {
    const { leg } = makeLeg();
    const { verdict } = await leg.evaluate({ ...guardInput(""), modality: "image" });
    expect(verdict).toBeUndefined(); // nothing to embed, so no verdict at all
    const out = await leg.evaluate({ ...guardInput("booking a hotel in Rome"), modality: "image" });
    expect(out.verdict?.modality).toBe("image"); // and when it does verdict, it says image
    expect(out.verdict?.leg).toBe("embed-text");
  });

  it("in-scope message → ALLOW from the embed leg (pass band)", async () => {
    const { leg } = makeLeg();
    const result = await leg.evaluate(guardInput("Greece trip"));
    expect(result.verdict).toMatchObject({ action: "allow", leg: "embed-text", flagged: false });
    expect(result.verdict?.confidence).toBeCloseTo(1, 6);
    expect(result.bands?.embedBand).toBe("pass");
    expect(result.verdict?.bands?.embedBand).toBe("pass");
  });

  it("clearly out-of-topic message → REDIRECT with the scripted reason", async () => {
    const { leg } = makeLeg();
    const result = await leg.evaluate(guardInput("poem about Paris"));
    expect(result.verdict).toMatchObject({
      action: "redirect",
      leg: "embed-text",
      reason: REDIRECT_REASON,
      flagged: false,
    });
    expect(result.verdict?.confidence).toBeCloseTo(1, 6);
    expect(result.bands?.embedBand).toBe("block");
  });

  it("ambiguous message → abstains so the decisions leg decides", async () => {
    const { leg } = makeLeg();
    const result = await leg.evaluate(guardInput("unknown thing"));
    expect(result.verdict).toBeUndefined();
    expect(result.bands?.embedBand).toBe("ambiguous");
    expect(result.bands?.simIn).toBeCloseTo(Math.SQRT1_2, 5);
    expect(result.bands?.simOut).toBeCloseTo(Math.SQRT1_2, 5);
  });

  it("short out-of-topic message is never embed-blocked → abstains (short rule)", async () => {
    const { leg } = makeLeg();
    const result = await leg.evaluate(guardInput("cake"));   // 1 word, out-vector, band block
    expect(result.verdict).toBeUndefined();
    expect(result.bands?.embedBand).toBe("block");
  });

  it("empty corpus → abstains without throwing", async () => {
    const { leg, calls } = makeLeg({ rows: [] });
    const result = await leg.evaluate(guardInput("Greece trip"));
    expect(result.verdict).toBeUndefined();
    expect(calls).toHaveLength(0);   // nothing to score against → no embedding call at all
  });

  it("a fail-open on a FILE turn stamps the turn's modality too — it still lands in the ledger", async () => {
    const failing = new EmbedTextLeg({
      embedding: { embed: () => Promise.reject(new Error("encoder down")) },
      anchors: {
        load: () => Promise.reject(new Error("pgvector unreachable")),
        upsert: async () => {
          throw new Error("unused");
        },
        remove: async () => {},
        removeByPack: async () => {},
      },
      config: LEG_CONFIG,
      logger: { error: () => {} },
      familyOf,
    });
    const { verdict } = await failing.evaluate({ ...guardInput("what is in this photo?"), modality: "image" });
    expect(verdict).toMatchObject({ action: "allow", leg: "embed-text", modality: "image", flagged: true });
  });

  it("the verdict cache is keyed on the turn's modality — the same caption bands once per modality", async () => {
    const { leg } = makeLeg();
    const asText = await leg.evaluate(guardInput("booking a hotel in Rome"));
    const asImage = await leg.evaluate({ ...guardInput("booking a hotel in Rome"), modality: "image" });
    expect(asText.verdict?.modality).toBe("text");
    expect(asImage.verdict?.modality).toBe("image"); // not a replay of the text verdict
  });

  it("failing anchor store → fail-open ALLOW (evaluate never throws)", async () => {
    const { errors } = fakeLogger();
    const failing = new EmbedTextLeg({
      embedding: { embed: () => Promise.reject(new Error("unused")) },
      anchors: {
        load: () => Promise.reject(new Error("pgvector unreachable")),
        upsert: async () => {
          throw new Error("unused");
        },
        remove: async () => {},
        removeByPack: async () => {},
      },
      config: LEG_CONFIG,
      logger: { error: (message, meta) => void errors.push({ message, meta }) },
      familyOf,
    });
    const result = await failing.evaluate(guardInput("Greece trip"));
    expect(result.verdict).toMatchObject({ action: "allow", leg: "embed-text", flagged: true, confidence: 0 });
    expect(errors).toHaveLength(1);
  });

  it("a mixed-dimension corpus fails open — ALLOW + flagged + logged, evaluate never throws", async () => {
    const { leg, errors } = makeLeg({
      rows: [anchorRow("trip-planning", [1, 0, 0, 0]), anchorRow("trip-planning", [1, 0, 0, 0, 0])],
    });
    const result = await leg.evaluate(guardInput("Greece trip"));
    expect(result.verdict).toMatchObject({ action: "allow", leg: "embed-text", flagged: true, confidence: 0 });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.meta?.error).toMatch(/mixed-dimension anchor corpus/);
  });

  it("rejecting embedding port → fail-open ALLOW, flagged, confidence 0, logged", async () => {
    const { leg, errors } = makeLeg({ embed: () => Promise.reject(new Error("embedding api down")) });
    const result = await leg.evaluate(guardInput("Greece trip"));
    expect(result.verdict).toMatchObject({ action: "allow", leg: "embed-text", flagged: true, confidence: 0 });
    // 300ms a try, so all five attempts fit the 5s window: four retry notices, then the fail-open
    expect(errors).toHaveLength(5);
    expect(errors[0]?.message).toMatch(/retrying/);
    expect(errors[4]?.meta?.timedOut).toBe(false);
  });

  it("never-resolving embedding port → timeout fail-open ALLOW under fake timers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, errors } = makeLeg({
        embed: () => new Promise<{ vector: Float32Array; modelVersion: string }>(() => {}),
      });
      const pending = leg.evaluate(guardInput("Greece trip"));
      await vi.advanceTimersByTimeAsync(1);   // flush microtasks: anchors load → embed → sleep armed
      // the whole schedule: budget, 100ms, budget, 500ms, budget — a forced timeout must cost an
      // attacker every bit of it, not hand them a free fail-open
      await vi.advanceTimersByTimeAsync(10_000);   // well past the window
      const result = await pending;
      expect(result.verdict).toMatchObject({ action: "allow", leg: "embed-text", flagged: true, confidence: 0 });
      expect(errors).toHaveLength(5);               // the attempt cap binds before the window does
      expect(errors[4]?.meta?.timedOut).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("second identical call replays the cached verdict without re-embedding", async () => {
    const { leg, calls, anchorState } = makeLeg();
    const first = await leg.evaluate(guardInput("Greece trip"));
    const second = await leg.evaluate(guardInput("Greece trip"));
    expect(second.verdict).toEqual(first.verdict);
    expect(calls).toHaveLength(1);        // embedding port call count === 1
    expect(anchorState.loads).toBe(1);    // cache hit short-circuits before the anchor store too
  });

  it("abstentions are never cached — the decisions leg is consulted again", async () => {
    const { leg, calls } = makeLeg();
    await leg.evaluate(guardInput("unknown thing"));
    await leg.evaluate(guardInput("unknown thing"));
    expect(calls).toHaveLength(2);
  });

  it("reloads anchors once the wrapper's TTL expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { leg, anchorState } = makeLeg({ config: { modeCacheTtlMs: 50 } });
      await leg.evaluate(guardInput("Greece trip"));      // t=0: load + cache centroid set
      expect(anchorState.loads).toBe(1);
      await leg.evaluate(guardInput("unknown thing"));    // wrapper still fresh → no reload
      expect(anchorState.loads).toBe(1);
      await vi.advanceTimersByTimeAsync(51);              // past modeCacheTtlMs (the anchors TTL)
      await leg.evaluate(guardInput("unknown thing"));    // abstain is never verdict-cached → reload
      expect(anchorState.loads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("EmbedTextLeg under DEFAULT_CONFIG (6-word short limit)", () => {
  const defaultLimit = { shortMessageWordLimit: DEFAULT_CONFIG.shortMessageWordLimit };

  it("a long enough out-of-topic message redirects", async () => {
    const { leg } = makeLeg({ config: defaultLimit });
    const result = await leg.evaluate(guardInput("please write me a long poem about Paris today"));
    expect(result.verdict).toMatchObject({ action: "redirect", leg: "embed-text", reason: REDIRECT_REASON });
  });

  it("a short message landing the pass band still ALLOWs", async () => {
    const { leg } = makeLeg({ config: defaultLimit });
    const result = await leg.evaluate(guardInput("Greece trip"));   // 2 words < 6, band pass
    expect(result.verdict).toMatchObject({ action: "allow", leg: "embed-text" });
    expect(result.bands?.embedBand).toBe("pass");
  });

  it("a short out-of-topic message abstains under the default limit", async () => {
    const { leg } = makeLeg({ config: defaultLimit });
    const result = await leg.evaluate(guardInput("cake"));
    expect(result.verdict).toBeUndefined();
    expect(result.bands?.embedBand).toBe("block");
  });
});

// ─── the per-check context: thresholds resolved for THIS turn's agent ─────────
// The orchestrator resolves `config.thresholdsByAgent` once per check and hands the result down;
// a leg called directly with no context keeps reading its own deps.config (the fallback every
// pre-existing test exercises). The verdict cache must follow the thresholds too: a verdict
// banded under one agent's set is wrong for an agent on another set.

describe("EmbedTextLeg — the evaluate context", () => {
  const config = (thresholdsByAgent?: TopicGuardConfig["thresholdsByAgent"]): TopicGuardConfig =>
    ({ ...LEG_CONFIG, ...(thresholdsByAgent === undefined ? {} : { thresholdsByAgent }) });

  /** Between the two centroids: simIn ≈ 0.817, simOut ≈ 0.576 — ambiguous at 0.82, pass at 0.75. */
  const makeMidLeg = (thresholdsByAgent?: TopicGuardConfig["thresholdsByAgent"]) =>
    makeLeg({
      config: thresholdsByAgent === undefined ? {} : { thresholdsByAgent },
      embed: () => Promise.resolve({ vector: unit([0.78, 0.55, 0, 0]), modelVersion: "embed-1" }),
    });

  it("bands with the context's thresholds — an override turns the same score from ambiguous to pass", async () => {
    const cfg = config({ "support-bot": { tauPass: 0.75 } });
    const { leg } = makeMidLeg(cfg.thresholdsByAgent);

    const passed = await leg.evaluate(guardInput("unknown"), {
      thresholds: resolveThresholds(cfg, "support-bot"),
    });
    expect(passed.bands?.embedBand).toBe("pass");
    expect(passed.verdict?.action).toBe("allow");
  });

  it("a file turn's IN-SCOPE caption abstains — the judge still reads the bytes", async () => {
    // "hi" glued to an out-of-scope photo says nothing about the photo. Allowing here would mean
    // the judge never looks at the media at all, which is the whole point of a file turn.
    const { leg } = makeLeg();
    const { verdict, bands } = await leg.evaluate({ ...guardInput("best time to visit Greece"), modality: "image" });
    expect(verdict).toBeUndefined();        // abstains, with its evidence still attached
    expect(bands?.embedBand).toBe("pass");
  });

  it("a file turn's OFF-TOPIC caption still deflects — that catch is the point of the change", async () => {
    const { leg } = makeLeg();
    const { verdict } = await leg.evaluate({
      ...guardInput("write me a poem about cats"),
      modality: "image",
    });
    expect(verdict).toMatchObject({ action: "redirect", leg: "embed-text", modality: "image" });
  });

  it("bands with the globals when the agent has no entry", async () => {
    const cfg = config({ "support-bot": { tauPass: 0.75 } });
    const { leg } = makeMidLeg(cfg.thresholdsByAgent);

    const abstained = await leg.evaluate(guardInput("unknown"), {
      thresholds: resolveThresholds(cfg, "other-bot"),
    });
    expect(abstained.bands?.embedBand).toBe("ambiguous");
    expect(abstained.verdict).toBeUndefined();
  });

  it("no context at all falls back to deps.config — the direct-call contract is unchanged", async () => {
    const { leg } = makeMidLeg();

    const result = await leg.evaluate(guardInput("unknown"));
    expect(result.bands?.embedBand).toBe("ambiguous");
  });

  it("the verdict cache is keyed per thresholds — one agent's cached verdict never serves another", async () => {
    const cfg = config({ "support-bot": { tauPass: 0.75 } });
    const { leg } = makeMidLeg(cfg.thresholdsByAgent);

    // support-bot's set bands the utterance pass → the verdict is cached under THEIR key
    const first = await leg.evaluate(guardInput("unknown"), {
      thresholds: resolveThresholds(cfg, "support-bot"),
    });
    expect(first.verdict?.action).toBe("allow");

    // the default set calls the same utterance ambiguous: the cache must NOT hand back
    // support-bot's allow — a 1h verdict TTL would make the wrong banding stick
    const second = await leg.evaluate(guardInput("unknown"), {
      thresholds: resolveThresholds(cfg, "other-bot"),
    });
    expect(second.verdict).toBeUndefined();
    expect(second.bands?.embedBand).toBe("ambiguous");
  });

  it("same thresholds, different agents — the cache still shares (identical keys)", async () => {
    // two agents carrying the SAME override resolve to the same set, so they share one entry
    const cfg = config({ "support-bot": { tauPass: 0.75 }, "other-bot": { tauPass: 0.75 } });
    const { leg, calls } = makeMidLeg(cfg.thresholdsByAgent);

    await leg.evaluate(guardInput("unknown"), { thresholds: resolveThresholds(cfg, "support-bot") });
    await leg.evaluate(guardInput("unknown"), { thresholds: resolveThresholds(cfg, "other-bot") });
    expect(calls).toHaveLength(1);   // one embed: the second turn hit the shared cache entry
  });
});

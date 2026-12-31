import { describe, expect, it } from "vitest";
import {
  createMemoryStores,
  type AnchorRow, type Verdict,
} from "../src/index";

/** createMemoryStores is the canonical in-memory reference: these tests pin the exact
 *  semantics later packages must match. */

// A minimal valid anchor row; each test overrides only the field it is pinning.
const row = (overrides: Partial<Omit<AnchorRow, "id">> = {}): Omit<AnchorRow, "id"> => ({
  cluster: "in-scope:travel",
  utterance: "book me a flight to paris",
  vector: new Float32Array([0.1, 0.2, 0.3]),
  corpusVersion: "c1",
  modelVersion: "m1",
  modality: "text",
  ...overrides,
});

describe("createMemoryStores", () => {
  describe("anchorStore.upsert", () => {
    it("upsert preserves a caller-minted id", async () => {
      const { anchorStore } = createMemoryStores();
      const stored = await anchorStore.upsert({ ...row(), id: "travel:paris" });
      expect(stored.id).toBe("travel:paris");
    });

    it("upsert synthesizes anchor-N when id is absent", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "caller:minted" });   // must not consume a number
      const first = await anchorStore.upsert(row());
      const second = await anchorStore.upsert(row({ utterance: "hotels in rome" }));
      expect(first.id).toBe("anchor-1");
      expect(second.id).toBe("anchor-2");
    });

    it("upsert is idempotent by id", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "travel:paris" });
      await anchorStore.upsert({ ...row(), id: "travel:paris", utterance: "paris in april" });
      const rows = await anchorStore.load("text");
      expect(rows).toHaveLength(1);
      expect(rows[0].utterance).toBe("paris in april");
    });
  });

  describe("anchorStore.load", () => {
    it("load filters by modality", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert(row({ modality: "text" }));
      await anchorStore.upsert(row({ modality: "image", utterance: "a beach photo" }));
      const images = await anchorStore.load("image");
      expect(images).toHaveLength(1);
      expect(images[0].modality).toBe("image");
    });

    it("anchorFilter narrows load", async () => {
      // two rows differing only in modelVersion — only the m1 one survives
      const byModel = createMemoryStores({ anchorFilter: { modelVersion: "m1" } });
      await byModel.anchorStore.upsert(row({ modelVersion: "m1" }));
      await byModel.anchorStore.upsert(row({ modelVersion: "m2" }));
      const m1Only = await byModel.anchorStore.load("text");
      expect(m1Only).toHaveLength(1);
      expect(m1Only[0].modelVersion).toBe("m1");

      // two rows differing only in corpusVersion
      const byCorpus = createMemoryStores({ anchorFilter: { corpusVersion: "c1" } });
      await byCorpus.anchorStore.upsert(row({ corpusVersion: "c1" }));
      await byCorpus.anchorStore.upsert(row({ corpusVersion: "c2" }));
      const c1Only = await byCorpus.anchorStore.load("text");
      expect(c1Only).toHaveLength(1);
      expect(c1Only[0].corpusVersion).toBe("c1");
    });
  });

  describe("anchorStore.remove", () => {
    it("remove deletes the row by id — the other rows survive in order", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "travel:paris" });
      await anchorStore.upsert({ ...row(), id: "travel:rome", utterance: "hotels in rome" });
      await anchorStore.upsert({ ...row(), id: "in-scope:travel:my trips" });

      await anchorStore.remove("travel:paris");

      const rows = await anchorStore.load("text");
      expect(rows.map((r) => r.id)).toEqual(["travel:rome", "in-scope:travel:my trips"]);
    });

    it("remove on an unknown id resolves without touching anything", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "in-scope:travel:my trips" });
      await expect(anchorStore.remove("absent")).resolves.toBeUndefined();
      expect(await anchorStore.load("text")).toHaveLength(1);
    });
  });

  describe("anchorStore.removeByPack", () => {
    it("removes ALL of a pack's rows by default, across versions", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "travel:trip_planning:paris", packId: "travel", packVersion: "0.3.0" });
      await anchorStore.upsert({ ...row(), id: "travel:trip_planning:rome", packId: "travel", packVersion: "0.4.0" });
      await anchorStore.upsert({ ...row(), id: "generic:greetings:hello", packId: "generic", packVersion: "1.0.0" });
      await anchorStore.upsert({ ...row(), id: "in-scope:travel:my trips" });

      await anchorStore.removeByPack("travel");

      const rows = await anchorStore.load("text");
      expect(rows.map((r) => r.id).sort()).toEqual(["generic:greetings:hello", "in-scope:travel:my trips"]);
    });

    it("keepVersion spares only that version — other versions and version-less pack rows go", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "travel:kept", packId: "travel", packVersion: "0.3.0" });
      await anchorStore.upsert({ ...row(), id: "travel:stale", packId: "travel", packVersion: "0.2.0" });
      await anchorStore.upsert({ ...row(), id: "travel:unversioned", packId: "travel" });
      await anchorStore.upsert({ ...row(), id: "in-scope:travel:my trips" });

      await anchorStore.removeByPack("travel", { keepVersion: "0.3.0" });

      const rows = await anchorStore.load("text");
      expect(rows.map((r) => r.id).sort()).toEqual(["in-scope:travel:my trips", "travel:kept"]);
    });

    it("a row without provenance survives removeByPack — the consumer-local guarantee", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "in-scope:travel:my trips" });

      await anchorStore.removeByPack("anything");

      const rows = await anchorStore.load("text");
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe("in-scope:travel:my trips");
    });

    it("removeByPack on a pack that never landed resolves without touching anything", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "in-scope:travel:my trips" });
      await expect(anchorStore.removeByPack("absent")).resolves.toBeUndefined();
      expect(await anchorStore.load("text")).toHaveLength(1);
    });
  });

  describe("anchorStore pack provenance", () => {
    it("provenance fields round-trip through upsert and load", async () => {
      const { anchorStore } = createMemoryStores();
      const stored = await anchorStore.upsert({
        ...row(), id: "travel:trip_planning:paris", packId: "travel", packVersion: "0.3.0",
      });
      expect(stored.packId).toBe("travel");
      expect(stored.packVersion).toBe("0.3.0");

      const rows = await anchorStore.load("text");
      expect(rows).toHaveLength(1);
      expect(rows[0].packId).toBe("travel");
      expect(rows[0].packVersion).toBe("0.3.0");
    });

    it("an upsert without provenance stays provenance-free", async () => {
      const { anchorStore } = createMemoryStores();
      const stored = await anchorStore.upsert({ ...row(), id: "in-scope:travel:my trips" });
      expect("packId" in stored).toBe(false);
      expect("packVersion" in stored).toBe(false);
    });
  });

  describe("anchorStore.nearest", () => {
    it("nearest ranks by true cosine, descending — order and values on known 3-dim vectors", async () => {
      const { anchorStore } = createMemoryStores();
      // seeded scrambled on purpose: the answer's order must come from the math, not insertion
      await anchorStore.upsert({ ...row(), id: "opposite", vector: new Float32Array([-1, 0, 0]) });
      await anchorStore.upsert({ ...row(), id: "exact", vector: new Float32Array([1, 0, 0]) });
      // an image row among the text ones on purpose: nearest is not a load — it sees every row
      await anchorStore.upsert({ ...row(), id: "orthogonal", vector: new Float32Array([0, 1, 0]), modality: "image" });
      await anchorStore.upsert({ ...row(), id: "diagonal", vector: new Float32Array([Math.SQRT1_2, Math.SQRT1_2, 0]) });

      const nearest = await anchorStore.nearest!(new Float32Array([1, 0, 0]));

      expect(nearest.map((r) => r.id)).toEqual(["exact", "diagonal", "orthogonal", "opposite"]);
      expect(nearest[0].similarity).toBeCloseTo(1, 6);
      expect(nearest[1].similarity).toBeCloseTo(Math.SQRT1_2, 5);
      expect(nearest[2].similarity).toBe(0);
      expect(nearest[3].similarity).toBeCloseTo(-1, 6);
    });

    it("nearest respects limit, and defaults to 5 rows without it", async () => {
      const { anchorStore } = createMemoryStores();
      // [k,1,0] vs [1,0,0] scores k/√(k²+1), strictly larger as k grows — ids alone pin the ranking
      for (let k = 0; k < 7; k++) {
        await anchorStore.upsert({ ...row(), id: `k${k}`, vector: new Float32Array([k, 1, 0]) });
      }

      const two = await anchorStore.nearest!(new Float32Array([1, 0, 0]), { limit: 2 });
      expect(two.map((r) => r.id)).toEqual(["k6", "k5"]);

      const five = await anchorStore.nearest!(new Float32Array([1, 0, 0]));
      expect(five.map((r) => r.id)).toEqual(["k6", "k5", "k4", "k3", "k2"]);
    });

    it("nearest scores a zero-norm query or row 0 — the embed leg's zero-vector rule, never NaN", async () => {
      const { anchorStore } = createMemoryStores();
      await anchorStore.upsert({ ...row(), id: "real", vector: new Float32Array([1, 0, 0]) });
      await anchorStore.upsert({ ...row(), id: "all_zero", vector: new Float32Array([0, 0, 0]) });

      // zero-norm QUERY: nothing to compare against, every row scores 0
      const fromZeroQuery = await anchorStore.nearest!(new Float32Array([0, 0, 0]));
      expect(fromZeroQuery.map((r) => r.similarity)).toEqual([0, 0]);

      // zero-norm ROW against a real query: 0 as well, so it sorts last instead of poisoning
      const fromReal = await anchorStore.nearest!(new Float32Array([1, 0, 0]));
      expect(fromReal.map((r) => r.id)).toEqual(["real", "all_zero"]);
      expect(fromReal.find((r) => r.id === "all_zero")?.similarity).toBe(0);
    });

    it("nearest on an empty store resolves to []", async () => {
      const { anchorStore } = createMemoryStores();
      expect(await anchorStore.nearest!(new Float32Array([1, 0, 0]))).toEqual([]);
    });
  });

  describe("modeStore", () => {
    it("mode resolve falls back to defaultMode", async () => {
      expect(await createMemoryStores().modeStore.resolve("unknown_agent")).toBe("shadow");
      expect(await createMemoryStores({ defaultMode: "enforce" }).modeStore.resolve("unknown_agent"))
        .toBe("enforce");
    });

    it("mode set then resolve", async () => {
      const { modeStore } = createMemoryStores();
      await modeStore.set("support_bot", "enforce");
      expect(await modeStore.resolve("support_bot")).toBe("enforce");
    });

    it("mode peek returns the stored row after a set, with no updatedAt — memory does not track time", async () => {
      const { modeStore } = createMemoryStores();
      await modeStore.set("support_bot", "disabled");
      const peeked = await modeStore.peek!("support_bot");
      expect(peeked?.mode).toBe("disabled");
      expect("updatedAt" in (peeked ?? {})).toBe(false);
    });

    it("mode peek is undefined for an agent with no stored row", async () => {
      const { modeStore } = createMemoryStores();
      expect(await modeStore.peek!("never_peeked")).toBeUndefined();
    });

    it("mode peek is undefined for a never-set agent even though resolve returns the default — the raw read", async () => {
      const { modeStore } = createMemoryStores({ defaultMode: "enforce" });
      // resolve applies the fallback; peek must not echo it
      expect(await modeStore.resolve("raw_only")).toBe("enforce");
      expect(await modeStore.peek!("raw_only")).toBeUndefined();
    });
  });

  describe("thresholdStore", () => {
    it("createMemoryStores always provides a thresholdStore", () => {
      expect(createMemoryStores().thresholdStore).toBeDefined();
    });

    it("threshold resolve is undefined for a never-set agent — the config globals band the check", async () => {
      const { thresholdStore } = createMemoryStores();
      expect(await thresholdStore!.resolve("never_set")).toBeUndefined();
    });

    it("threshold set then resolve returns the bands", async () => {
      const { thresholdStore } = createMemoryStores();
      await thresholdStore!.set("support_bot", { llmAllow: 0.4, llmBlock: 0.75 });
      expect(await thresholdStore!.resolve("support_bot")).toEqual({ llmAllow: 0.4, llmBlock: 0.75 });
    });

    it("threshold peek returns the bands with an updatedAt", async () => {
      const { thresholdStore } = createMemoryStores();
      await thresholdStore!.set("support_bot", { llmAllow: 0.4, llmBlock: 0.75 });
      const peeked = await thresholdStore!.peek!("support_bot");
      expect(peeked?.llmAllow).toBe(0.4);
      expect(peeked?.llmBlock).toBe(0.75);
      expect(peeked?.updatedAt).toBeInstanceOf(Date);
    });

    it("threshold peek is undefined for an agent with no stored row", async () => {
      const { thresholdStore } = createMemoryStores();
      expect(await thresholdStore!.peek!("never_peeked")).toBeUndefined();
    });

    it("threshold remove makes resolve undefined again — back to the globals", async () => {
      const { thresholdStore } = createMemoryStores();
      await thresholdStore!.set("support_bot", { llmAllow: 0.4, llmBlock: 0.75 });
      await thresholdStore!.remove("support_bot");
      expect(await thresholdStore!.resolve("support_bot")).toBeUndefined();
    });

    it("threshold rows are per-agent — two agents never see each other's bands", async () => {
      const { thresholdStore } = createMemoryStores();
      await thresholdStore!.set("support_bot", { llmAllow: 0.4, llmBlock: 0.75 });
      await thresholdStore!.set("sales_bot", { llmAllow: 0.2, llmBlock: 0.9 });
      expect(await thresholdStore!.resolve("support_bot")).toEqual({ llmAllow: 0.4, llmBlock: 0.75 });
      expect(await thresholdStore!.resolve("sales_bot")).toEqual({ llmAllow: 0.2, llmBlock: 0.9 });
    });

    it("threshold list returns EVERY row with its agent and an updatedAt — orphans included", async () => {
      const { thresholdStore } = createMemoryStores();
      await thresholdStore!.set("support_bot", { llmAllow: 0.4, llmBlock: 0.75 });
      // an agent no registry contains: the row a registry-driven enumeration could never see
      await thresholdStore!.set("retired_bot", { llmAllow: 0.2, llmBlock: 0.9 });

      const rows = await thresholdStore!.list!();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({
        agent: "support_bot",
        llmAllow: 0.4,
        llmBlock: 0.75,
        updatedAt: expect.any(Date),        // the same per-read stamp peek mints
      });
      expect(rows[1]?.agent).toBe("retired_bot");

      // remove takes the row out of the listing too — the list tracks the table, not a snapshot
      await thresholdStore!.remove("support_bot");
      expect((await thresholdStore!.list!()).map((row) => row.agent)).toEqual(["retired_bot"]);
    });

    it("threshold list of an empty store is an empty array", async () => {
      const { thresholdStore } = createMemoryStores();
      expect(await thresholdStore!.list!()).toEqual([]);
    });
  });

  describe("driftStore", () => {
    it("drift streak cycle", async () => {
      const { driftStore } = createMemoryStores();
      expect(await driftStore.getStreak("k")).toBe(0);
      await driftStore.setStreak("k", 2);
      expect(await driftStore.getStreak("k")).toBe(2);
    });

    it("drift block window", async () => {
      const { driftStore } = createMemoryStores();
      await driftStore.block("k", new Date(Date.now() + 60_000));
      expect(await driftStore.isBlocked("k")).toBe(true);
      await driftStore.block("k", new Date(Date.now() - 60_000));
      expect(await driftStore.isBlocked("k")).toBe(false);
    });

    it("drift unblock deletes the row — isBlocked false, streak gone, list empty", async () => {
      const { driftStore } = createMemoryStores();
      await driftStore.setStreak("k", 3);
      await driftStore.block("k", new Date(Date.now() + 60_000));
      expect(await driftStore.isBlocked("k")).toBe(true);

      await driftStore.unblock("k");

      expect(await driftStore.isBlocked("k")).toBe(false);
      expect(await driftStore.getStreak("k")).toBe(0);
      expect(await driftStore.listBlocked()).toEqual([]);
    });

    it("drift unblock on an unknown key resolves — nothing to delete is not an error", async () => {
      const { driftStore } = createMemoryStores();
      await expect(driftStore.unblock("never_blocked")).resolves.toBeUndefined();
    });

    it("drift listBlocked returns every row — a streak without a window omits blockedUntil", async () => {
      const { driftStore } = createMemoryStores();
      const windowA = new Date(Date.now() + 60_000);
      const windowB = new Date(Date.now() + 120_000);
      await driftStore.setStreak("both_a", 2);
      await driftStore.block("both_a", windowA);
      await driftStore.setStreak("both_b", 1);
      await driftStore.block("both_b", windowB);
      await driftStore.setStreak("streak_only", 4);   // accumulating, not yet blocked

      const rows = await driftStore.listBlocked();

      expect(rows.map((r) => r.identityKey).sort())
        .toEqual(["both_a", "both_b", "streak_only"]);
      const byKey = new Map(rows.map((r) => [r.identityKey, r]));
      expect(byKey.get("both_a")?.streak).toBe(2);
      expect(byKey.get("both_a")?.blockedUntil).toEqual(windowA);
      expect(byKey.get("both_b")?.streak).toBe(1);
      expect(byKey.get("both_b")?.blockedUntil).toEqual(windowB);
      expect(byKey.get("streak_only")?.streak).toBe(4);
      expect("blockedUntil" in (byKey.get("streak_only") ?? {})).toBe(false);
    });
  });

  describe("verdictSink", () => {
    it("verdictSink.write resolves", async () => {
      const { verdictSink } = createMemoryStores();
      const verdict: Verdict & { agent: string; identityKey: string } = {
        action: "allow", confidence: 1, leg: "orchestrator", modality: "text",
        latencyMs: 0, flagged: false, agent: "support_bot", identityKey: "k",
      };
      await expect(verdictSink.write(verdict)).resolves.toBeUndefined();
    });
  });
});

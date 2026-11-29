import { describe, expect, it } from "vitest";
import {
  createMemoryStores,
  type AnchorRow, type Verdict,
} from "../src/index";

/**
 * createMemoryStores is the canonical in-memory reference for core's four storage ports, so the
 * tests pin the exact semantics later packages must match: id handling (caller-minted vs
 * synthesized), dedupe-by-id, the load filters, the mode fallback, the drift windows, and the
 * quiet sink.
 */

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
      // modelVersion: two rows that differ only there — only the m1 one survives
      const byModel = createMemoryStores({ anchorFilter: { modelVersion: "m1" } });
      await byModel.anchorStore.upsert(row({ modelVersion: "m1" }));
      await byModel.anchorStore.upsert(row({ modelVersion: "m2" }));
      const m1Only = await byModel.anchorStore.load("text");
      expect(m1Only).toHaveLength(1);
      expect(m1Only[0].modelVersion).toBe("m1");

      // corpusVersion: same shape, one key over
      const byCorpus = createMemoryStores({ anchorFilter: { corpusVersion: "c1" } });
      await byCorpus.anchorStore.upsert(row({ corpusVersion: "c1" }));
      await byCorpus.anchorStore.upsert(row({ corpusVersion: "c2" }));
      const c1Only = await byCorpus.anchorStore.load("text");
      expect(c1Only).toHaveLength(1);
      expect(c1Only[0].corpusVersion).toBe("c1");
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

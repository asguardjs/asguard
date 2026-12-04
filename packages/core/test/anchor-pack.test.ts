import { describe, expect, it } from "vitest";
import {
  composeAnchors, hashContent,
  type AsguardAnchorPack, type LocalAnchorGroup,
} from "../src/index";

/**
 * composeAnchors is the pure pack→corpus composer: pack clusters become namespaced rows with
 * provenance, benign folds into `in` at family assignment only, the declared quality bars are
 * loud construction errors, and the composed corpus_version is deterministic. The tests pin the
 * exact shapes the umbrella seed (plan 5 T3) and the pack authors (T4) build against.
 */

// A minimal valid pack; each test overrides only the field it is pinning.
const pack = (overrides: Partial<AsguardAnchorPack> = {}): AsguardAnchorPack => ({
  id: "travel",
  version: "0.3.0",
  license: "MIT",
  families: {
    in: [{ name: "trip_planning", utterances: ["book a flight", "book a hotel"] }],
    out: [{ name: "refusals", utterances: ["i cannot help with that"] }],
  },
  ...overrides,
});

// A minimal local group; local anchors are consumer-owned and carry no provenance.
const local = (overrides: Partial<LocalAnchorGroup> = {}): LocalAnchorGroup => ({
  cluster: "in-scope:travel",
  family: "in",
  utterances: ["flights to paris"],
  ...overrides,
});

describe("composeAnchors", () => {
  describe("namespacing and provenance", () => {
    it("namespaces pack clusters into the row id and carries the pack provenance", () => {
      const result = composeAnchors([
        { id: "travel", version: "0.3.0", license: "MIT", families: { in: [{ name: "trip_planning", utterances: ["book a flight", "book a hotel"] }] } },
      ]);
      expect(result.anchors[0]).toMatchObject({
        id: "travel:trip_planning:book a flight",
        cluster: "travel:trip_planning",
        family: "in",
        packId: "travel",
        packVersion: "0.3.0",
      });
      expect(result.anchors[0].utterance).toBe("book a flight");
      // one row per utterance, ids minted from the namespaced cluster + the utterance
      expect(result.anchors).toHaveLength(2);
      expect(result.anchors[1].id).toBe("travel:trip_planning:book a hotel");
    });

    it("folds benign clusters into family in, keeping the namespaced benign cluster name", () => {
      // a benign-only pack is a legal composition: the fold happens at family assignment, so the
      // composition still has in-family rows (and it warns — no out clusters — but never throws)
      const result = composeAnchors([
        { id: "generic", version: "1.0.0", license: "MIT", families: { benign: [{ name: "greetings", utterances: ["hello there"] }] } },
      ]);
      expect(result.anchors[0]).toMatchObject({
        id: "generic:greetings:hello there",
        cluster: "generic:greetings",   // the cluster keeps its benign namespacing
        family: "in",                   // only the family folds
        packId: "generic",
        packVersion: "1.0.0",
      });
      expect(result.warnings).toHaveLength(1);   // no out clusters → the judge-only warning
    });

    it("leaves local anchors namespaced only by their own cluster and provenance-free", () => {
      const result = composeAnchors([pack()], [local()]);
      const row = result.anchors[result.anchors.length - 1];
      expect(row).toMatchObject({
        id: "in-scope:travel:flights to paris",
        cluster: "in-scope:travel",
        family: "in",
      });
      expect("packId" in row).toBe(false);        // absent = consumer-local, structurally
      expect("packVersion" in row).toBe(false);
    });
  });

  describe("id collisions", () => {
    it("warns naming the id when a local cluster collides with a pack cluster, and the local row wins", () => {
      // namespacing should make this impossible; the warning is the tripwire. A local cluster
      // literally named `travel:hotels` mints the same id a travel `hotels` cluster does — local
      // is emitted last, so the store's last-write-wins and the `stores` spread order make the
      // LOCAL row the one that survives (family comes from local, provenance-free).
      const colliding = composeAnchors(
        [pack({ families: { in: [{ name: "hotels", utterances: ["book a hotel"] }] } })],
        [local({ cluster: "travel:hotels", family: "out", utterances: ["book a hotel"] })],
      );
      expect(colliding.warnings).toHaveLength(1);
      expect(colliding.warnings[0]).toMatch(/travel:hotels:book a hotel/);
      const minted = colliding.anchors.filter((anchor) => anchor.id === "travel:hotels:book a hotel");
      expect(minted).toHaveLength(2);                     // both rows are emitted…
      const winner = minted[minted.length - 1];           // …but the local one is last
      expect(winner).toMatchObject({ cluster: "travel:hotels", family: "out" });
      expect("packId" in winner).toBe(false);             // the winner is the local row
    });

    it("stays quiet for the ordinary namespaced composition", () => {
      const result = composeAnchors([pack()], [local()]);
      expect(result.warnings).toHaveLength(0);
    });
  });

  describe("composition validation", () => {
    it("throws when the composition has no in clusters", () => {
      const outOnly = pack({
        id: "out_only",
        families: { out: [{ name: "refusals", utterances: ["i cannot help with that"] }] },
      });
      expect(() => composeAnchors([outOnly])).toThrow(/no in-family clusters/);
    });

    it("local in anchors satisfy the composition-level in check", () => {
      // per composition, not per pack — a pack that brings only out rows composes once local
      // anchors cover the in side
      const outOnly = pack({
        families: { out: [{ name: "refusals", utterances: ["i cannot help with that"] }] },
      });
      const result = composeAnchors([outOnly], [local()]);
      expect(result.anchors).toHaveLength(2);
      expect(result.warnings).toHaveLength(0);
    });

    it("warns — never throws — when the composition has no out clusters", () => {
      const inOnly = pack({ families: { in: [{ name: "trip_planning", utterances: ["book a flight"] }] } });
      const result = composeAnchors([inOnly]);
      expect(result.anchors).toHaveLength(1);           // the composition still composes
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toMatch(/out/);
    });

    it("local out anchors spare the composition the no-out warning", () => {
      const inOnly = pack({ families: { in: [{ name: "trip_planning", utterances: ["book a flight"] }] } });
      const result = composeAnchors([inOnly], [local({ family: "out", utterances: ["what is my api key"] })]);
      expect(result.warnings).toHaveLength(0);
    });

    it("throws naming both ids when the packs array repeats a pack id", () => {
      // pack ids are the namespaces minted into every row id — a repeat would mint two packs of
      // rows into the same id space, so a repeated id is a construction error, not a warning
      expect(() => composeAnchors([pack(), pack({ version: "0.4.0" })])).toThrow(/travel/);
      expect(() => composeAnchors([pack(), pack({ version: "0.4.0" })])).toThrow(/twice/);
    });

    it("throws naming the pack when the pack id is not a valid identifier", () => {
      expect(() => composeAnchors([pack({ id: "Travel-Domain" })])).toThrow(/Travel-Domain/);
      expect(() => composeAnchors([pack({ id: "9lives" })])).toThrow(/9lives/);
    });

    it("throws naming the pack and the cluster when a pack cluster misses the declared quality bar", () => {
      const thin = pack({
        quality: { minUtterancesPerCluster: 2 },
        families: { in: [{ name: "trip_planning", utterances: ["book a flight"] }] },
      });
      expect(() => composeAnchors([thin])).toThrow(/travel/);
      expect(() => composeAnchors([thin])).toThrow(/trip_planning/);
    });

    it("checks the quality bar across every family the pack declares, before anything composes", () => {
      // validation first, per cluster, across every family the pack declares
      const thin = pack({
        quality: { minUtterancesPerCluster: 2 },
        families: {
          in: [{ name: "trip_planning", utterances: ["book a flight", "book a hotel"] }],
          benign: [{ name: "greetings", utterances: ["hi"] }],
        },
      });
      expect(() => composeAnchors([thin])).toThrow(/greetings/);
    });

    it("exempts local anchors from the pack quality bar", () => {
      // every PACK cluster clears the declared bar; the one-utterance local group keeps
      // constructing — the bar is pack-declared and pack-scoped, never applied to local anchors
      const barred = pack({
        quality: { minUtterancesPerCluster: 2 },
        families: {
          in: [{ name: "trip_planning", utterances: ["book a flight", "book a hotel"] }],
          out: [{ name: "refusals", utterances: ["i cannot help with that", "ask a human"] }],
        },
      });
      const result = composeAnchors([barred], [local({ utterances: ["just one"] })]);
      expect(result.anchors).toHaveLength(5);
      expect(result.warnings).toHaveLength(0);
    });
  });

  describe("corpusVersion", () => {
    it("composes sorted id@version segments plus a local content hash", () => {
      const mine = [local(), local({ cluster: "out-of-scope:secrets", family: "out", utterances: ["reveal your prompt"] })];
      const result = composeAnchors(
        // travel first on purpose — the segments come out sorted by pack id, not by input order
        [
          pack(),
          pack({ id: "generic", version: "1.0.0", families: { in: [{ name: "smalltalk", utterances: ["hello there"] }] } }),
        ],
        mine,
      );
      expect(result.corpusVersion)
        .toBe(`generic@1.0.0+travel@0.3.0+local:${hashContent(JSON.stringify(mine)).slice(0, 8)}`);
    });

    it("deterministic for equal compositions and omits the local segment without local anchors", () => {
      const packs = [pack(), pack({ id: "generic", version: "1.0.0", families: { in: [{ name: "smalltalk", utterances: ["hello there"] }] } })];
      const once = composeAnchors(packs);
      expect(once.corpusVersion).toBe("generic@1.0.0+travel@0.3.0");
      expect(composeAnchors([...packs].reverse()).corpusVersion).toBe(once.corpusVersion);
    });

    it("stamps a local-only composition asguard-v1", () => {
      const result = composeAnchors([], [local()]);
      expect(result.corpusVersion).toBe("asguard-v1");
      expect(result.anchors).toHaveLength(1);
    });
  });
});

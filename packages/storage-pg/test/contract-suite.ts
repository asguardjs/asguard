// The port-behavior suite every storage arm must pass, against the ports only — a green arm
// is drop-in interchangeable. `make` returns a FRESH `StoresBundle` (empty state, never
// closed — the pool-owning arm tears it down); cases key their writes, rows compare by VALUE.
import { beforeAll, describe, expect, it } from "vitest";
import type { AnchorFilter, AnchorRow, StoresBundle, Verdict } from "@asguardjs/asguard-core";

type AnchorInput = Omit<AnchorRow, "id"> & { id?: string };

/** The corpus/model versions the filter cases write against; the filtered variant is built around them. */
const FILTER = { modelVersion: "contract-m1", corpusVersion: "contract-c1" } as const;

/**
 * 768 dims (the pg pin — a shorter row is not storable in a `vector(768)` column), unit
 * length, `v[0] = 1`: exactly representable in float32, so a pg arm stores it bit-exactly.
 * The memory arm ignores dims and norm, so this fixture is valid for both arms.
 */
function fixtureVector(): Float32Array {
  const vector = new Float32Array(768);
  vector[0] = 1;
  return vector;
}

/**
 * A unit 768-dim vector with `value` at each `[index, value]` position — the `nearest` seeds.
 * Positions carry exactly-representable values (1, 0) or `Math.SQRT1_2`, whose float32
 * rounding is identical on both arms because pg stores the shortest round-trippable text.
 */
function unitAt(entries: Array<[number, number]>): Float32Array {
  const vector = new Float32Array(768);
  for (const [index, value] of entries) vector[index] = value;
  return vector;
}

/** A valid anchor row; `cluster` doubles as the case's unique key — every test reads its own rows back by it. */
function anchorRow(cluster: string, overrides: Partial<AnchorInput> = {}): AnchorInput {
  return {
    cluster,
    utterance: `contract row — ${cluster}`,
    vector: fixtureVector(),
    corpusVersion: FILTER.corpusVersion,
    modelVersion: FILTER.modelVersion,
    modality: "text",
    ...overrides,
  };
}

/** Every text row whose id is `id` — scoped to one case's key, so a shared bundle never bleeds between cases. */
async function rowsById(stores: StoresBundle, id: string): Promise<AnchorRow[]> {
  return (await stores.anchorStore.load("text")).filter((row) => row.id === id);
}

/** Same, keyed by cluster — for rows the store synthesized an id for. */
async function rowsByCluster(stores: StoresBundle, cluster: string): Promise<AnchorRow[]> {
  return (await stores.anchorStore.load("text")).filter((row) => row.cluster === cluster);
}

/** The minimum a sink can be handed: a verdict plus the two identity fields the port adds. */
function verdict(): Verdict & { agent: string; identityKey: string } {
  return {
    action: "allow",
    confidence: 1,
    leg: "orchestrator",
    modality: "text",
    latencyMs: 0,
    flagged: false,
    agent: "contract-agent",
    identityKey: "contract-identity",
  };
}

/**
 * Register the port contract for one storage arm. Call once per arm; pair with
 * `defineAnchorFilterContract` for the `anchorFilter`-narrowed variant.
 */
export function defineStoreContract(name: string, make: () => Promise<StoresBundle>): void {
  describe(`${name} store contract`, () => {
    // One bundle serves every block; cases key their writes, so no case reads another's rows.
    let stores: StoresBundle;
    beforeAll(async () => {
      stores = await make();
    });

    describe("anchorStore", () => {
      it("upsert keeps a caller-minted id and stores the row under it", async () => {
        const id = "contract:anchors:caller";
        const stored = await stores.anchorStore.upsert(
          anchorRow("contract/anchors/caller", { id }),
        );
        expect(stored.id).toBe(id);
        // value fields, not identity — pg hands back a fresh row, memory the same object
        expect(stored.cluster).toBe("contract/anchors/caller");
        expect(stored.utterance).toBe("contract row — contract/anchors/caller");
        expect(stored.modality).toBe("text");
        expect(stored.modelVersion).toBe(FILTER.modelVersion);
        expect(stored.corpusVersion).toBe(FILTER.corpusVersion);
        expect(Array.from(stored.vector)).toEqual(Array.from(fixtureVector()));
        const rows = await rowsById(stores, id);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.cluster).toBe("contract/anchors/caller");
      });

      it("upsert is idempotent by id — the second write replaces it, load returns one row", async () => {
        const id = "contract:anchors:dedupe";
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/dedupe", { id, utterance: "first write" }),
        );
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/dedupe", { id, utterance: "second write" }),
        );
        const rows = await rowsById(stores, id);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.utterance).toBe("second write");
      });

      it("upsert synthesizes anchor-N when the row arrives without an id", async () => {
        const stored = await stores.anchorStore.upsert(anchorRow("contract/anchors/synth"));
        expect(stored.id).toMatch(/^anchor-\d+$/);
        const rows = await rowsById(stores, stored.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.cluster).toBe("contract/anchors/synth");
      });

      it("load filters by modality", async () => {
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/modality-text", { modality: "text" }),
        );
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/modality-image", { modality: "image" }),
        );
        expect(await rowsByCluster(stores, "contract/anchors/modality-text")).toHaveLength(1);
        const images = (await stores.anchorStore.load("image")).filter(
          (row) => row.cluster === "contract/anchors/modality-image",
        );
        expect(images).toHaveLength(1);
        expect(images[0]?.modality).toBe("image");
        const leaked = (await stores.anchorStore.load("image")).filter(
          (row) => row.cluster === "contract/anchors/modality-text",
        );
        expect(leaked).toHaveLength(0);
      });

      it("remove then load excludes the row", async () => {
        const id = "contract:anchors:remove";
        await stores.anchorStore.upsert(anchorRow("contract/anchors/remove", { id }));
        expect(await rowsById(stores, id)).toHaveLength(1);
        await stores.anchorStore.remove(id);
        expect(await rowsById(stores, id)).toHaveLength(0);
      });

      it("removeByPack removes all rows of that pack and nothing else", async () => {
        const pack = "contract:packs:sweep";
        const otherPack = "contract:packs:sweep-other";
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/sweep-v1", {
            id: "contract:anchors:sweep-v1", packId: pack, packVersion: "v1",
          }),
        );
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/sweep-v2", {
            id: "contract:anchors:sweep-v2", packId: pack, packVersion: "v2",
          }),
        );
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/sweep-other", { id: "contract:anchors:sweep-other", packId: otherPack }),
        );
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/sweep-local", { id: "contract:anchors:sweep-local" }),
        );
        await stores.anchorStore.removeByPack(pack);
        expect(await rowsById(stores, "contract:anchors:sweep-v1")).toHaveLength(0);
        expect(await rowsById(stores, "contract:anchors:sweep-v2")).toHaveLength(0);
        expect(await rowsById(stores, "contract:anchors:sweep-other")).toHaveLength(1);
        expect(await rowsById(stores, "contract:anchors:sweep-local")).toHaveLength(1);
      });

      it("keepVersion spares only the current version", async () => {
        const pack = "contract:packs:reseed";
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/reseed-cur", {
            id: "contract:anchors:reseed-cur", packId: pack, packVersion: "v2",
          }),
        );
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/reseed-old", {
            id: "contract:anchors:reseed-old", packId: pack, packVersion: "v1",
          }),
        );
        // the pack's version-less rows are NOT spared: a versioned re-seed stays idempotent
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/reseed-nv", { id: "contract:anchors:reseed-nv", packId: pack }),
        );
        await stores.anchorStore.removeByPack(pack, { keepVersion: "v2" });
        expect(await rowsById(stores, "contract:anchors:reseed-cur")).toHaveLength(1);
        expect(await rowsById(stores, "contract:anchors:reseed-old")).toHaveLength(0);
        expect(await rowsById(stores, "contract:anchors:reseed-nv")).toHaveLength(0);
      });

      it("a local row (no provenance) survives removeByPack", async () => {
        const localId = "contract:anchors:local-survivor";
        await stores.anchorStore.upsert(anchorRow("contract/anchors/local-survivor", { id: localId }));
        // the sweep must actually run here — otherwise the survival below passes vacuously
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/local-target", {
            id: "contract:anchors:local-target", packId: "contract:packs:local-sweep",
          }),
        );
        await stores.anchorStore.removeByPack("contract:packs:local-sweep");
        expect(await rowsById(stores, "contract:anchors:local-target")).toHaveLength(0);
        expect(await rowsById(stores, localId)).toHaveLength(1);
      });

      it("a local upsert over a pack id clears the provenance — last write wins", async () => {
        const id = "contract:anchors:overwrite";
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/overwrite", {
            id, packId: "contract:packs:overwrite", packVersion: "v1",
          }),
        );
        expect((await rowsById(stores, id))[0]?.packId).toBe("contract:packs:overwrite");
        await stores.anchorStore.upsert(
          anchorRow("contract/anchors/overwrite", { id, utterance: "rewritten locally" }),
        );
        const rows = await rowsById(stores, id);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.packId).toBeUndefined();
        expect(rows[0]?.packVersion).toBeUndefined();
        await stores.anchorStore.removeByPack("contract:packs:overwrite");
        expect(await rowsById(stores, id)).toHaveLength(1);
      });

      // Nearest parity: same seeds and query on every arm, so a green run on memory and pg IS
      // the parity proof (pgvector float4 vs the reference's float64 — pinned at 5 decimals).
      // The `!` is deliberate: optional on the port, required for arms conforming here.
      it("nearest ranks the corpus by cosine, descending — parity-checked across arms", async () => {
        // Unit 768-dim seeds; the query is one of its own (exact match = 1 by construction),
        // plus an image row — nearest is not a load, it sees every modality. This bundle has
        // no filter, so the raw-search pin lives in the filtered contract below.
        const query = unitAt([
          [0, Math.SQRT1_2],
          [1, Math.SQRT1_2],
        ]);
        const seeds: Array<AnchorInput & { id: string }> = [
          { ...anchorRow("contract/anchors/near-diagonal", { vector: query }), id: "contract:anchors:near-diagonal" },
          // two look-alikes on the corpus axes, both √½ — the tie band
          { ...anchorRow("contract/anchors/near-exact", { vector: unitAt([[0, 1]]) }), id: "contract:anchors:near-exact" },
          { ...anchorRow("contract/anchors/near-secondaxis", { vector: unitAt([[1, 1]]) }), id: "contract:anchors:near-secondaxis" },
          // a different modality, cosine 0 — nearest is not a load
          { ...anchorRow("contract/anchors/near-image", { vector: unitAt([[2, 1]]), modality: "image" }), id: "contract:anchors:near-image" },
          // the query's exact opposite: −1, the floor of a cosine similarity
          { ...anchorRow("contract/anchors/near-opposite", { vector: unitAt([[0, -Math.SQRT1_2], [1, -Math.SQRT1_2]]) }), id: "contract:anchors:near-opposite" },
        ];
        for (const seed of seeds) await stores.anchorStore.upsert(seed);

        // A limit wide enough to cover the shared bundle: only this case's own rows are compared.
        const mine = (await stores.anchorStore.nearest!(query, { limit: 50 })).filter(
          (row) => row.id.startsWith("contract:anchors:near-"),
        );

        // What is asserted is the order RETURNED — ties pinned as a set, since a tie has no
        // defined order. Re-sorting first would test the test.
        expect(mine).toHaveLength(5);
        const ids = mine.map((row) => row.id);
        expect(ids[0]).toBe("contract:anchors:near-diagonal"); // 1 — the query itself, first
        expect(ids.slice(1, 3).sort()).toEqual([
          "contract:anchors:near-exact",
          "contract:anchors:near-secondaxis",
        ]);
        expect(ids[3]).toBe("contract:anchors:near-image"); // 0 — strictly after the tie band
        expect(ids[4]).toBe("contract:anchors:near-opposite"); // −1 — the floor, last

        // float tolerance, not equality: pg's float4 vs the reference's float64 agree to
        // ~1e-7; a genuinely different operator would miss by ≥ 0.29
        expect(mine[0]?.similarity).toBeCloseTo(1, 5);
        expect(mine[1]?.similarity).toBeCloseTo(Math.SQRT1_2, 5);
        expect(mine[2]?.similarity).toBeCloseTo(Math.SQRT1_2, 5);
        expect(mine[3]?.similarity).toBeCloseTo(0, 5);
        expect(mine[4]?.similarity).toBeCloseTo(-1, 5);
        // shape parity with `load`: corpus fields plus `similarity`, NULL provenance unset
        expect(mine[0]?.vector).toBeInstanceOf(Float32Array);
        expect(mine[0]?.packId).toBeUndefined();
        expect(mine[0]?.packVersion).toBeUndefined();
      });

      // The zero-norm query: the port scores it 0 on EVERY row — never NaN — whatever a
      // store's cosine does with a zero operand (pgvector's `<=>` answers NaN). Ids are
      // deliberately not asserted: at all-tied 0 the order is the arm's own.
      it("nearest scores a zero-norm query 0 on every row — never NaN, limit respected", async () => {
        for (const suffix of ["a", "b", "c"]) {
          await stores.anchorStore.upsert(
            anchorRow(`contract/anchors/zeroq-${suffix}`, { id: `contract:anchors:zeroq-${suffix}` }),
          );
        }
        const zero = new Float32Array(768); // every component 0 — the embed leg's zero-vector case

        const nearest = await stores.anchorStore.nearest!(zero, { limit: 2 });

        expect(nearest).toHaveLength(2); // the limit, not the whole corpus
        for (const row of nearest) {
          expect(Number.isNaN(row.similarity)).toBe(false); // the NaN a raw `<=>` would leak
          expect(row.similarity).toBe(0); // strictly 0 — the port's zero-vector rule
          expect(row.vector).toBeInstanceOf(Float32Array); // a full anchor row, not a bare score
        }
      });
    });

    describe("anchorStore synthesized-id collision (a store nobody has minted ids on)", () => {
      // Its OWN bundle: the case only collides if the mint counter is still at zero.
      let fresh: StoresBundle;
      beforeAll(async () => {
        fresh = await make();
      });

      it("an id-less upsert that synthesizes anchor-1 replaces a caller-minted anchor-1 row", async () => {
        // A row already lives under the id the store is about to synthesize; dedupe-by-id is
        // the defined semantic, so the mint replaces it — one row, never two under the same id.
        const caller = await fresh.anchorStore.upsert(
          anchorRow("contract/anchors/collision-caller", { id: "anchor-1" }),
        );
        expect(caller.id).toBe("anchor-1");

        const minted = await fresh.anchorStore.upsert(
          anchorRow("contract/anchors/collision-synth"),
        );
        expect(minted.id).toBe("anchor-1"); // the mint collided with the caller's id, by design

        const rows = await rowsById(fresh, "anchor-1");
        expect(rows).toHaveLength(1); // one row under the id, not two
        expect(rows[0]?.cluster).toBe("contract/anchors/collision-synth"); // the caller's row is gone

        // and a caller-minted row never advances the counter — the next mint is anchor-2
        const next = await fresh.anchorStore.upsert(anchorRow("contract/anchors/collision-next"));
        expect(next.id).toBe("anchor-2");
      });
    });

    describe("modeStore", () => {
      it("an unknown agent resolves to the factory defaultMode — the shadow ship-state", async () => {
        expect(await stores.modeStore.resolve("contract/agent/unknown")).toBe("shadow");
      });

      it("set then resolve roundtrips, and never leaks to another agent", async () => {
        await stores.modeStore.set("contract/agent/enforced", "enforce");
        expect(await stores.modeStore.resolve("contract/agent/enforced")).toBe("enforce");
        expect(await stores.modeStore.resolve("contract/agent/untouched")).toBe("shadow");
      });

      // `peek` is the RAW read — row existence and last write — which `resolve` cannot answer
      // (it applies the defaultMode). The `!` is deliberate: optional on the port, required here.
      it("peek returns the stored row for a known agent", async () => {
        await stores.modeStore.set("contract/agent/peeked", "disabled");
        const peeked = await stores.modeStore.peek!("contract/agent/peeked");
        expect(peeked?.mode).toBe("disabled");
        // updatedAt is arm-dependent (absent on memory); present, it must be a Date, not a string.
        if (peeked?.updatedAt !== undefined) expect(peeked.updatedAt).toBeInstanceOf(Date);
      });

      it("peek is undefined for an unknown agent — the raw read, not the defaultMode fallback", async () => {
        const agent = "contract/agent/never-peeked";
        // the fallback IS resolve's answer for this agent; peek must not echo it
        expect(await stores.modeStore.resolve(agent)).toBe("shadow");
        expect(await stores.modeStore.peek!(agent)).toBeUndefined();
      });
    });

    // `failModeStore` is optional on `StoresBundle` for the same reason thresholdStore is, so
    // the `!` is load-bearing the same way: an arm that ships without one fails HERE, loudly,
    // instead of silently leaving every outage to fail open.
    describe("failModeStore", () => {
      it("an unknown agent resolves to open — fail-open is the default, never a stored row", async () => {
        expect(await stores.failModeStore!.resolve("contract/agent/unknown")).toBe("open");
      });

      it("set then resolve roundtrips, and never leaks to another agent", async () => {
        await stores.failModeStore!.set("contract/agent/strict", "closed");
        expect(await stores.failModeStore!.resolve("contract/agent/strict")).toBe("closed");
        expect(await stores.failModeStore!.resolve("contract/agent/untouched")).toBe("open");
      });

      it("flip it back and the row says open — a closed switch is not a one-way door", async () => {
        await stores.failModeStore!.set("contract/agent/strict", "open");
        expect(await stores.failModeStore!.resolve("contract/agent/strict")).toBe("open");
      });

      it("peek returns the stored row, with a Date where the arm tracks one", async () => {
        await stores.failModeStore!.set("contract/agent/peeked", "closed");
        const peeked = await stores.failModeStore!.peek!("contract/agent/peeked");
        expect(peeked?.mode).toBe("closed");
        // updatedAt is arm-dependent (absent on memory); present, it must be a Date, not a string.
        if (peeked?.updatedAt !== undefined) expect(peeked.updatedAt).toBeInstanceOf(Date);
      });

      it("peek is undefined for an unknown agent — the raw read, not the default fallback", async () => {
        const agent = "contract/agent/never-peeked";
        expect(await stores.failModeStore!.resolve(agent)).toBe("open");
        expect(await stores.failModeStore!.peek!(agent)).toBeUndefined();
      });
    });

    // `thresholdStore` is optional on `StoresBundle`, so the `!` is load-bearing: an arm that
    // ships without one fails HERE, loudly, instead of silently leaving the bands to the
    // config globals. Cases compare with `toBeCloseTo` because pg's `real` column rounds —
    // memory returns the exact number it was handed.
    describe("thresholdStore", () => {
      it("resolve is undefined for an agent with no row — the config globals band the check", async () => {
        expect(await stores.thresholdStore!.resolve("contract/thresholds/unknown")).toBeUndefined();
      });

      it("set then resolve roundtrips, and never leaks to another agent", async () => {
        await stores.thresholdStore!.set("contract/thresholds/pinned", {
          llmAllow: 0.85,
          llmBlock: 0.3,
        });
        const resolved = await stores.thresholdStore!.resolve("contract/thresholds/pinned");
        expect(resolved?.llmAllow).toBeCloseTo(0.85, 5);
        expect(resolved?.llmBlock).toBeCloseTo(0.3, 5);
        // the neighbor was never written: its resolve is still the no-row answer
        expect(await stores.thresholdStore!.resolve("contract/thresholds/neighbor")).toBeUndefined();
      });

      // `peek` is the operator surface: the raw row and its last write, which `resolve`
      // (the read path the orchestrator uses) cannot answer. Optional on the port like
      // `ModeStore.peek`; required here.
      it("peek returns the stored row with updatedAt, and undefined for an unknown agent", async () => {
        await stores.thresholdStore!.set("contract/thresholds/peeked", {
          llmAllow: 0.75,
          llmBlock: 0.25,
        });
        const peeked = await stores.thresholdStore!.peek!("contract/thresholds/peeked");
        expect(peeked?.llmAllow).toBeCloseTo(0.75, 5);
        expect(peeked?.llmBlock).toBeCloseTo(0.25, 5);
        // every arm that returns a row returns a timestamp with it — memory mints one per
        // read, pg persists one — and it must be a Date, not a string.
        expect(peeked?.updatedAt).toBeInstanceOf(Date);
        expect(await stores.thresholdStore!.peek!("contract/thresholds/never-peeked")).toBeUndefined();
      });

      // `remove` is the operator clearing an override — the ROW goes, so the agent falls back
      // to the globals, and the key is settable again afterwards (a delete, not a tombstone).
      it("remove drops the row — resolve reads undefined again, then a re-set lands", async () => {
        const agent = "contract/thresholds/removed";
        await stores.thresholdStore!.set(agent, { llmAllow: 0.6, llmBlock: 0.2 });
        expect(await stores.thresholdStore!.resolve(agent)).toBeDefined();

        await stores.thresholdStore!.remove(agent);

        expect(await stores.thresholdStore!.resolve(agent)).toBeUndefined();
        expect(await stores.thresholdStore!.peek!(agent)).toBeUndefined();
        await stores.thresholdStore!.set(agent, { llmAllow: 0.7, llmBlock: 0.4 });
        expect((await stores.thresholdStore!.resolve(agent))?.llmAllow).toBeCloseTo(0.7, 5);
      });

      it("remove of an unknown agent resolves — nothing to delete is not an error", async () => {
        await expect(
          stores.thresholdStore!.remove("contract/thresholds/never-set"),
        ).resolves.toBeUndefined();
      });

      // `list` is the registry-blind listing: EVERY row, an agent no registry contains included.
      // This is what keeps an override whose agent left the registry discoverable — the one
      // thing a registry-driven enumeration structurally cannot do. Optional on the port like
      // `peek`; required here.
      it("list returns every row with its agent, orphans included", async () => {
        const rows = await stores.thresholdStore!.list!();
        // one bundle serves the whole block, so earlier cases' rows may be here: this case
        // pins its OWN row — agent, bands, timestamp — not the table's full contents
        await stores.thresholdStore!.set("contract/thresholds/listed", { llmAllow: 0.8, llmBlock: 0.3 });
        await stores.thresholdStore!.set("contract/thresholds/orphan", { llmAllow: 0.9, llmBlock: 0.2 });
        const after = await stores.thresholdStore!.list!();
        expect(after.length).toBe(rows.length + 2);
        const listed = after.find((row) => row.agent === "contract/thresholds/listed");
        expect(listed?.llmAllow).toBeCloseTo(0.8, 5);
        expect(listed?.llmBlock).toBeCloseTo(0.3, 5);
        expect(listed?.updatedAt).toBeInstanceOf(Date);
        // the orphan is in the listing: no registry anywhere contains it
        expect(after.some((row) => row.agent === "contract/thresholds/orphan")).toBe(true);
      });
    });

    describe("driftStore", () => {
      it("getStreak is 0 for an identity with no history", async () => {
        expect(await stores.driftStore.getStreak("contract/drift/streak-default")).toBe(0);
      });

      it("setStreak is visible through getStreak", async () => {
        await stores.driftStore.setStreak("contract/drift/streak", 3);
        expect(await stores.driftStore.getStreak("contract/drift/streak")).toBe(3);
      });

      it("block(future) blocks the identity", async () => {
        await stores.driftStore.block("contract/drift/blocked", new Date(Date.now() + 60_000));
        expect(await stores.driftStore.isBlocked("contract/drift/blocked")).toBe(true);
      });

      it("block(past) does not block — a window is live only strictly before its deadline", async () => {
        const key = "contract/drift/window";
        await stores.driftStore.block(key, new Date(Date.now() + 60_000));
        expect(await stores.driftStore.isBlocked(key)).toBe(true);
        // re-blocking with a spent window must REPLACE the live one (pg: UPDATE, not INSERT)
        await stores.driftStore.block(key, new Date(Date.now() - 60_000));
        expect(await stores.driftStore.isBlocked(key)).toBe(false);
      });

      // `unblock` is the operator's reset, and the ROW goes — window and streak — because
      // the design persists the streak across a block: expiry alone would let the next
      // redirect re-block immediately.
      it("unblock deletes the row — a reset identity reads as never-blocked", async () => {
        const key = "contract/drift/unblocked";
        await stores.driftStore.setStreak(key, 2);
        await stores.driftStore.block(key, new Date(Date.now() + 60_000));
        expect(await stores.driftStore.isBlocked(key)).toBe(true);

        await stores.driftStore.unblock(key);

        expect(await stores.driftStore.isBlocked(key)).toBe(false);
        expect(await stores.driftStore.getStreak(key)).toBe(0);
        // the row is gone from the raw read too, not merely flipped to unblocked
        const listed = (await stores.driftStore.listBlocked()).filter(
          (row) => row.identityKey === key,
        );
        expect(listed).toHaveLength(0);
      });

      // Port-pinned: a reset of an identity that was never blocked is a no-op, not a 404.
      it("unblock of an unknown key resolves — nothing to delete is not an error", async () => {
        await expect(
          stores.driftStore.unblock("contract/drift/never-blocked"),
        ).resolves.toBeUndefined();
      });

      it("listBlocked returns every stored row — same rows, same shape, order unspecified", async () => {
        // Parity case: identical rows and shape on every arm, `blockedUntil` present exactly
        // where a window exists. Rows are unordered BY DEFINITION, so each arm sorts by key.
        const windowA = new Date(Date.now() + 60_000);
        const windowB = new Date(Date.now() + 120_000);
        await stores.driftStore.setStreak("contract/drift/list/both-a", 2);
        await stores.driftStore.block("contract/drift/list/both-a", windowA);
        await stores.driftStore.setStreak("contract/drift/list/both-b", 1);
        await stores.driftStore.block("contract/drift/list/both-b", windowB);
        // accumulating toward a block, not under one — the raw read shows this row too
        await stores.driftStore.setStreak("contract/drift/list/streak-only", 4);

        const mine = (await stores.driftStore.listBlocked())
          .filter((row) => row.identityKey.startsWith("contract/drift/list/"))
          .sort((a, b) => a.identityKey.localeCompare(b.identityKey));

        expect(mine.map((row) => row.identityKey)).toEqual([
          "contract/drift/list/both-a",
          "contract/drift/list/both-b",
          "contract/drift/list/streak-only",
        ]);
        expect(mine[0]?.streak).toBe(2);
        expect(mine[0]?.blockedUntil).toEqual(windowA);
        expect(mine[1]?.streak).toBe(1);
        expect(mine[1]?.blockedUntil).toEqual(windowB);
        expect(mine[2]?.streak).toBe(4);
        // the shape's absence convention: no window means NO KEY, not a null field
        expect("blockedUntil" in (mine[2] ?? {})).toBe(false);
      });

      // The degenerate row: `block` landed with no `setStreak` ever — window, no accumulated
      // streak. Still listed, with streak 0 (memory `?? 0`, pg NOT NULL DEFAULT 0), never
      // null, never omitted.
      it("listBlocked shows a block-only row with streak 0 — a block never set a streak", async () => {
        const key = "contract/drift/block-only";
        await stores.driftStore.block(key, new Date(Date.now() + 60_000));

        const rows = (await stores.driftStore.listBlocked()).filter(
          (row) => row.identityKey === key,
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]?.streak).toBe(0);
        expect(rows[0]?.blockedUntil).toBeInstanceOf(Date);
      });
    });

    describe("verdictSink", () => {
      it("write resolves — observability is the arm's own concern, the port only promises to accept", async () => {
        await expect(stores.verdictSink.write(verdict())).resolves.toBeUndefined();
      });
    });
  });
}

/**
 * Register the `anchorFilter` half of the contract for one storage arm. `make` receives the
 * filter and must hand back a fresh bundle narrowed by exactly it. Call it right after
 * `defineStoreContract` for the same arm.
 */
export function defineAnchorFilterContract(
  name: string,
  make: (filter: AnchorFilter) => Promise<StoresBundle>,
): void {
  describe(`${name} anchorFilter contract`, () => {
    let stores: StoresBundle;
    beforeAll(async () => {
      stores = await make({ ...FILTER });
    });

    it("anchorFilter narrows load by modelVersion", async () => {
      await stores.anchorStore.upsert(anchorRow("contract/filter/model-match"));
      await stores.anchorStore.upsert(
        anchorRow("contract/filter/model-other", { modelVersion: "contract-m2" }),
      );
      expect(await rowsByCluster(stores, "contract/filter/model-match")).toHaveLength(1);
      expect(await rowsByCluster(stores, "contract/filter/model-other")).toHaveLength(0);
    });

    it("anchorFilter narrows load by corpusVersion", async () => {
      await stores.anchorStore.upsert(anchorRow("contract/filter/corpus-match"));
      await stores.anchorStore.upsert(
        anchorRow("contract/filter/corpus-other", { corpusVersion: "contract-c2" }),
      );
      expect(await rowsByCluster(stores, "contract/filter/corpus-match")).toHaveLength(1);
      expect(await rowsByCluster(stores, "contract/filter/corpus-other")).toHaveLength(0);
    });

    it("anchorFilter narrows on both keys at once", async () => {
      await stores.anchorStore.upsert(anchorRow("contract/filter/both-match"));
      await stores.anchorStore.upsert(
        anchorRow("contract/filter/both-other", {
          modelVersion: "contract-m2",
          corpusVersion: "contract-c2",
        }),
      );
      expect(await rowsByCluster(stores, "contract/filter/both-match")).toHaveLength(1);
      expect(await rowsByCluster(stores, "contract/filter/both-other")).toHaveLength(0);
    });

    // The raw-search half of `nearest`: the filter narrows `load`, never the search. This
    // bundle IS filtered, and an off-corpus row OUTSCORING the in-corpus one is the sharpest
    // probe — leaking the filter into the search returns one row where two are required.
    it("nearest ignores the anchorFilter — an off-corpus row still ranks, and outranks", async () => {
      const query = unitAt([[0, 1]]); // the first axis
      await stores.anchorStore.upsert(
        anchorRow("contract/filter/near-in", {
          id: "contract:anchors:near-filter-in",
          vector: unitAt([[1, 1]]), // the second axis — cosine 0 to the query, in-corpus
        }),
      );
      await stores.anchorStore.upsert(
        anchorRow("contract/filter/near-out", {
          id: "contract:anchors:near-filter-out",
          vector: query, // cosine 1 — the exact match, and OUT of the corpus on modelVersion
          modelVersion: "contract-m2",
        }),
      );

      const mine = (await stores.anchorStore.nearest!(query, { limit: 50 })).filter(
        (row) => row.id.startsWith("contract:anchors:near-filter-"),
      );

      // off-corpus first: its 1 outranks the in-corpus 0 — the ranking is over the raw corpus
      expect(mine.map((row) => row.id)).toEqual([
        "contract:anchors:near-filter-out",
        "contract:anchors:near-filter-in",
      ]);
      expect(mine[0]?.similarity).toBeCloseTo(1, 5);
      expect(mine[1]?.similarity).toBeCloseTo(0, 5);
    });
  });
}

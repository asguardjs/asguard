// THE store contract: the port-behavior suite every asguard storage arm must pass to call
// itself a store. `make` hands the suite a `StoresBundle` (core's four storage ports) and
// every case below is written against those ports and nothing else — no arm internals, no
// database — so any arm that goes green here is drop-in interchangeable with any other arm
// that does. The memory arm (test/memory-arm.test.ts) proves the suite green without a
// database; the pg arms (Tasks 6-8) register against the very same cases.
//
// What a `make` must provide:
//   · a FRESH bundle per call — empty state, so the first id-less anchor upsert synthesizes
//     `anchor-1` (the synthesized-id counter is per store instance, never per process).
//   · nothing else: the suite never closes a bundle, because the `StoresBundle` port has no
//     close — an arm that owns a pool tears it down outside this suite.
//
// Isolation discipline: `make()` is called once per describe (twice per arm — the plain
// contract, plus the synthesized-id collision which needs a store nobody has minted ids on
// yet), and there is NO reset between cases. Each case therefore writes under ids/clusters/
// agents/identity keys that no other case touches and scopes its assertions to those keys:
// order-independent by construction, so nothing here depends on vitest's execution order.
//
// Assertion discipline: rows are compared by VALUE fields, never by object identity — the
// memory reference hands rows back by reference while pg returns fresh query results, and
// both are conformant.
import { beforeAll, describe, expect, it } from "vitest";
import type { AnchorFilter, AnchorRow, StoresBundle, Verdict } from "@triptip-org/asguard-core";

type AnchorInput = Omit<AnchorRow, "id"> & { id?: string };

/** The corpus/model versions the filter cases write against; the filtered variant is built around them. */
const FILTER = { modelVersion: "contract-m1", corpusVersion: "contract-c1" } as const;

/**
 * The valid anchor row every case writes: 768 dims (the storage plugin's embedding pin — a
 * shorter row is not storable in a `vector(768)` column), unit length (‖v‖ = exactly 1), and
 * `v[0] = 1` because 1 is exactly representable in float32, so a pg arm stores this
 * bit-exactly. The memory arm ignores dims and norm — the guards are pg-store behavior, not
 * reference behavior — so this fixture is valid for both arms.
 */
function fixtureVector(): Float32Array {
  const vector = new Float32Array(768);
  vector[0] = 1;
  return vector;
}

/**
 * A unit 768-dim vector with `value` at each `[index, value]` position and zeros elsewhere —
 * the seeds the `nearest` cases reason about, where every cosine is a chosen value. Unit
 * length is the pg arm's embedding pin and the memory arm ignores norm, so both arms accept
 * it; the positions carry exactly-representable values (1, 0) or `Math.SQRT1_2`, whose
 * float32 rounding is identical on both arms because the pg arm stores the shortest
 * round-trippable text for the very float32 this array holds.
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
 * Register the port contract for one storage arm. Call once per arm: `defineStoreContract`
 * covers the four ports, and `defineAnchorFilterContract` (below) covers the
 * `anchorFilter`-narrowed variant of the anchor store. Test helper — vitest imports by design.
 */
export function defineStoreContract(name: string, make: () => Promise<StoresBundle>): void {
  describe(`${name} store contract`, () => {
    // One bundle serves every port block: the four stores are independent, and each case
    // keys its writes so no case ever reads another's rows.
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
        // the synthesized id is the real storage key — the row is retrievable under it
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
        // the text row is invisible to an image load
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
        // every row of the swept pack is gone — both versions of it
        expect(await rowsById(stores, "contract:anchors:sweep-v1")).toHaveLength(0);
        expect(await rowsById(stores, "contract:anchors:sweep-v2")).toHaveLength(0);
        // nothing else moved: another pack's row and a local row both survive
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
        // the sweep must actually run over its own pack here — otherwise the survival below
        // would pass vacuously against a no-op implementation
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
        // the local rewrite carries no provenance, so the row drops out of the pack's reach
        const rows = await rowsById(stores, id);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.packId).toBeUndefined();
        expect(rows[0]?.packVersion).toBeUndefined();
        // and the sweep can no longer reach the row its provenance used to name
        await stores.anchorStore.removeByPack("contract:packs:overwrite");
        expect(await rowsById(stores, id)).toHaveLength(1);
      });

      // The nearest-parity case: the port's cosine search run against the SAME seed rows and
      // the SAME query vector on every arm, so a green run on memory and pg IS the parity
      // proof — same top-k ORDER, same similarities within float tolerance (pgvector stores
      // float4, so a pg similarity comes back a hair off the memory reference's float64
      // cosine). The `!` is deliberate, like `peek`'s: `nearest` is optional on the port so
      // pre-existing implementations still satisfy it, but an arm conforming to THIS suite
      // must provide it — a missing method fails loudly, never passes vacuously.
      it("nearest ranks the corpus by cosine, descending — parity-checked across arms", async () => {
        // Unit 768-dim seeds (the pg arm's embedding pin) along the axes the query reads, so
        // every similarity below is a known value. The query is one of its own seeds — the
        // exact match is 1 by construction — and the image row is there for what nearest IS:
        // not a load, it sees every modality. The raw-search half of the story (nearest
        // ignores the configured anchorFilter) has its own case in the filtered contract
        // below, because THIS bundle is built with no filter at all — nothing here could
        // catch an implementation that leaked the filter into the search.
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

        // A limit wide enough to cover the whole shared bundle: this case then asserts the
        // RELATIVE order of its own rows, never depending on how many rows other cases wrote.
        const mine = (await stores.anchorStore.nearest!(query, { limit: 50 })).filter(
          (row) => row.id.startsWith("contract:anchors:near-"),
        );

        // What is asserted is the order the store RETURNED — strict rows pinned to their
        // positions, the √½ tie band pinned as a set, because a tie has no defined order
        // (memory's stable sort, pg's ORDER BY). Re-sorting before comparing would test the
        // test: nearest-first truncation is the ordering a caller of the port actually gets.
        expect(mine).toHaveLength(5);
        const ids = mine.map((row) => row.id);
        expect(ids[0]).toBe("contract:anchors:near-diagonal"); // 1 — the query itself, first
        expect(ids.slice(1, 3).sort()).toEqual([
          "contract:anchors:near-exact",
          "contract:anchors:near-secondaxis",
        ]);
        expect(ids[3]).toBe("contract:anchors:near-image"); // 0 — strictly after the tie band
        expect(ids[4]).toBe("contract:anchors:near-opposite"); // −1 — the floor, last

        // float tolerance, not equality: pg's float4 store vs the memory reference's float64
        // cosine agree to ~1e-7 here, and a genuinely different operator (euclidean, say)
        // would miss by ≥ 0.29
        expect(mine[0]?.similarity).toBeCloseTo(1, 5);
        expect(mine[1]?.similarity).toBeCloseTo(Math.SQRT1_2, 5);
        expect(mine[2]?.similarity).toBeCloseTo(Math.SQRT1_2, 5);
        expect(mine[3]?.similarity).toBeCloseTo(0, 5);
        expect(mine[4]?.similarity).toBeCloseTo(-1, 5);
        // shape parity with `load`: the mapped rows carry the corpus fields plus `similarity`,
        // and NULL provenance reads back unset on every arm (value-undefined — the same
        // convention every other anchor case pins; key presence is arm-internal)
        expect(mine[0]?.vector).toBeInstanceOf(Float32Array);
        expect(mine[0]?.packId).toBeUndefined();
        expect(mine[0]?.packVersion).toBeUndefined();
      });

      // The zero-norm query: the port scores it 0 on EVERY row — never NaN — no matter what a
      // store's own cosine does with a zero operand (pgvector's `<=>` answers NaN, so
      // `1 - (zero <=> v)` would hand back NaN and fail this case loudly). The ids are
      // deliberately NOT asserted: with every similarity tied at 0 the port leaves the order
      // open, and the arms legitimately differ — memory's stable sort answers in insertion
      // order, a pg scan answers in heap order. What must hold on EVERY arm is the similarity,
      // the limit, and that rows still come back at all.
      it("nearest scores a zero-norm query 0 on every row — never NaN, limit respected", async () => {
        // the case's own rows, so the bundle certainly has rows to rank wherever this runs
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
      // This block takes its OWN bundle: the case only collides if the synthesized-id counter
      // is still at zero, which a fresh `make()` guarantees and a shared bundle would not.
      let fresh: StoresBundle;
      beforeAll(async () => {
        fresh = await make();
      });

      it("an id-less upsert that synthesizes anchor-1 replaces a caller-minted anchor-1 row", async () => {
        // The caller got there first: a row already lives under the id the store is about to
        // synthesize. Dedupe-by-id is the defined semantic, so the mint must land on that row
        // — replacing it, never creating a second row under the same id (pg: the same case
        // runs against `ON CONFLICT (id) DO UPDATE`).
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

      // `peek` is the RAW read — "does a row exist for this agent, and when was it last
      // written" — which `resolve` cannot answer (it applies the defaultMode fallback and
      // carries no timestamp). Optional on the port so older implementations still satisfy
      // it, but an arm conforming to THIS suite must provide it: the non-null assertion is
      // deliberate, so a missing method fails loudly instead of passing vacuously.
      it("peek returns the stored row for a known agent", async () => {
        await stores.modeStore.set("contract/agent/peeked", "disabled");
        const peeked = await stores.modeStore.peek!("contract/agent/peeked");
        expect(peeked?.mode).toBe("disabled");
        // updatedAt is arm-dependent: implementations that track time carry it (pg), those
        // that don't leave it absent (memory) — both conformant, but a present value must
        // still be a Date, never a string.
        if (peeked?.updatedAt !== undefined) expect(peeked.updatedAt).toBeInstanceOf(Date);
      });

      it("peek is undefined for an unknown agent — the raw read, not the defaultMode fallback", async () => {
        const agent = "contract/agent/never-peeked";
        // the fallback IS resolve's answer for this agent; peek must not echo it
        expect(await stores.modeStore.resolve(agent)).toBe("shadow");
        expect(await stores.modeStore.peek!(agent)).toBeUndefined();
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

      // `unblock` is the operator's reset for a drift block, and the ROW goes — window and
      // streak both. The streak must go with the window because the design letter persists
      // it across a block: expiry alone would leave it behind, and the next redirect would
      // re-block immediately. (pg: DELETE, not an UPDATE that nulls the window.)
      it("unblock deletes the row — a reset identity reads as never-blocked", async () => {
        const key = "contract/drift/unblocked";
        await stores.driftStore.setStreak(key, 2);
        await stores.driftStore.block(key, new Date(Date.now() + 60_000));
        expect(await stores.driftStore.isBlocked(key)).toBe(true);

        await stores.driftStore.unblock(key);

        expect(await stores.driftStore.isBlocked(key)).toBe(false);
        // the streak went with the window — 0, never 2 carried over
        expect(await stores.driftStore.getStreak(key)).toBe(0);
        // and the row is gone from the raw read too, not merely flipped to unblocked
        const listed = (await stores.driftStore.listBlocked()).filter(
          (row) => row.identityKey === key,
        );
        expect(listed).toHaveLength(0);
      });

      // Port-pinned: an unknown key deletes nothing and throws nothing — a reset of an
      // identity that was never blocked is a no-op, not a 404.
      it("unblock of an unknown key resolves — nothing to delete is not an error", async () => {
        await expect(
          stores.driftStore.unblock("contract/drift/never-blocked"),
        ).resolves.toBeUndefined();
      });

      it("listBlocked returns every stored row — same rows, same shape, order unspecified", async () => {
        // The parity case: memory and pg run these exact assertions, so a green run on each
        // arm IS the parity proof — identical rows, identical shape, `blockedUntil` present
        // exactly where a window exists. Rows come back unordered BY DEFINITION (a memory
        // Map iteration, a SQL scan without ORDER BY — neither promises an order), so each
        // arm sorts by identityKey before anything is compared; a caller that needs order
        // sorts client-side the same way.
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

      // The degenerate row: `block` landed without any `setStreak` ever running, so the row
      // has a window and no accumulated streak. It still shows up in the raw read — with
      // streak 0 (memory answers `?? 0`, pg answers the column's NOT NULL DEFAULT 0), never
      // a null and never an omitted row.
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
 * filter to build the variant with and must hand back a fresh bundle narrowed by exactly
 * that filter — the cases write in-corpus and out-of-corpus rows and read only the
 * in-corpus ones back. Call it right after `defineStoreContract` for the same arm.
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

    // The raw-search half of `nearest`: the filter narrows `load` to the corpus the embed leg
    // scores against, never the search — the operator hunting look-alikes of ONE verdict's
    // embedding wants every row the store holds, in-corpus or not. This is the arm-agnostic
    // place to pin it, because this bundle IS filtered (the `make` above built it that way on
    // every arm): an off-corpus row that OUTSCORES an in-corpus one is the sharpest probe —
    // a predicate on the search would hide the very row that ranks first, so an
    // implementation that leaked the filter into the search returns one row where two are
    // required and fails loudly on every arm.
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

      // both rows come back, off-corpus first: its 1 outranks the in-corpus row's 0, so this
      // also pins that the ranking is over the raw corpus and not the narrowed one
      expect(mine.map((row) => row.id)).toEqual([
        "contract:anchors:near-filter-out",
        "contract:anchors:near-filter-in",
      ]);
      expect(mine[0]?.similarity).toBeCloseTo(1, 5);
      expect(mine[1]?.similarity).toBeCloseTo(0, 5);
    });
  });
}

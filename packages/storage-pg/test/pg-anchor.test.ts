// The pg arm of the store contract for the anchor store. The bundle handed to the plain
// contract composes the FULL pg state: pg anchors (this task), pg modes + drift (Task 6),
// and the memory sink (still interim until Task 8, already covered by the memory arm).
// The anchorFilter variant composes only the pg anchor store — the filter cases never
// touch the other ports — with fresh memory references riding along.
//
// The pool belongs to THIS file, not to `make`: the contract suite never closes a bundle
// (`StoresBundle` has no close), so the arm that owns the pool tears it down in afterAll —
// the exact discipline the suite header asks of an arm.
//
// Isolation: `make` TRUNCATEs asguard_anchors/asguard_agent_modes/asguard_drift, and the
// pg-specific cases below scope their keys under pg/anchors/* so they never read a
// contract case's rows and never depend on vitest's execution order.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  createMemoryStores, type AnchorFilter, type AnchorRow, type StoresBundle,
} from "@triptip-org/asguard-core";
import { AsguardPgError } from "../src/error";
import { createPgAnchorStore } from "../src/pg-anchor-store";
import { createPgDriftStore } from "../src/pg-drift-store";
import { createPgModeStore } from "../src/pg-mode-store";
import { provisionStores } from "../src/schema";
import { defineAnchorFilterContract, defineStoreContract } from "./contract-suite";
import { describePg, PG_URL } from "./pg-harness";

type AnchorInput = Omit<AnchorRow, "id"> & { id?: string };

/**
 * The only anchor shape this store accepts: 768 dims (the embedding pin), unit-length —
 * `v[0] = 1` and zeros elsewhere is norm 1, and 1 is exactly representable in float32, so
 * the value survives the `vector` column bit-exactly.
 */
function anchorRow(cluster: string, overrides: Partial<AnchorInput> = {}): AnchorInput {
  const vector = new Float32Array(768);
  vector[0] = 1;
  return {
    cluster,
    utterance: `pg row — ${cluster}`,
    vector,
    corpusVersion: "t7-c1",
    modelVersion: "t7-m1",
    modality: "text",
    ...overrides,
  };
}

describePg("pg anchor store", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    const status = await provisionStores(pool);
    if (!status.ok) throw new Error(`provisioning failed: ${status.error}`);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * A FRESH bundle per call: the contract cases assume empty state, so `make` TRUNCATEs the
   * three pg tables before returning — which is also what keeps "first id-less mint is
   * anchor-1" true for the collision block (the mint counter is per store instance, and the
   * table behind it is empty).
   */
  const make = async (): Promise<StoresBundle> => {
    await pool.query("TRUNCATE \"asguard\".asguard_anchors, \"asguard\".asguard_agent_modes, \"asguard\".asguard_drift");
    return {
      ...createMemoryStores(),
      anchorStore: createPgAnchorStore(pool),
      modeStore: createPgModeStore(pool),
      driftStore: createPgDriftStore(pool),
    };
  };

  /**
   * The filter variant needs only a real pg anchor store — its cases never touch modes,
   * drift, or the sink — so the rest of the bundle stays fresh memory references.
   */
  const makeFiltered = async (filter: AnchorFilter): Promise<StoresBundle> => {
    await pool.query("TRUNCATE \"asguard\".asguard_anchors, \"asguard\".asguard_agent_modes, \"asguard\".asguard_drift");
    return {
      ...createMemoryStores(),
      anchorStore: createPgAnchorStore(pool, { anchorFilter: filter }),
    };
  };

  defineStoreContract("pg anchors", () => make());

  defineAnchorFilterContract("pg anchors (filtered)", makeFiltered);

  // ---------------------------------------------------------------------------
  // PG-specific behavior the port contract cannot see: serialization fidelity through
  // the `vector` column, the two guards that run before any SQL, and the version filter
  // applied in SQL. Keys stay under pg/anchors/* so nothing here reads a contract row.
  // ---------------------------------------------------------------------------

  it("a 768-dim unit vector round-trips the vector column — Float32Array, length 768, v[0] ≈ 1", async () => {
    const anchors = createPgAnchorStore(pool);
    const stored = await anchors.upsert(anchorRow("pg/anchors/roundtrip", {
      id: "pg:anchors:roundtrip",
    }));
    expect(stored.id).toBe("pg:anchors:roundtrip"); // the caller's id, never a DB-minted one

    const row = (await anchors.load("text")).find(
      (candidate) => candidate.cluster === "pg/anchors/roundtrip",
    );
    expect(row).toBeDefined();
    expect(row?.vector).toBeInstanceOf(Float32Array);
    expect(row?.vector).toHaveLength(768);
    expect(row?.vector[0]).toBeCloseTo(1, 6); // exactly representable, so bit-exact is available
  });

  it("a wrong-dims vector is rejected with DIMENSION_MISMATCH — message names modelVersion and 768", async () => {
    const anchors = createPgAnchorStore(pool);
    const vector = new Float32Array(4).fill(0.5); // unit-length on purpose: the dims guard fires first
    const failure = await anchors
      .upsert(anchorRow("pg/anchors/wrong-dims", { vector }))
      .then(() => null)
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(AsguardPgError);
    expect((failure as AsguardPgError).code).toBe("DIMENSION_MISMATCH");
    expect((failure as Error).message).toContain("t7-m1");
    expect((failure as Error).message).toContain("768");
    // and the row never reached the table
    const landed = (await anchors.load("text")).filter(
      (candidate) => candidate.cluster === "pg/anchors/wrong-dims",
    );
    expect(landed).toHaveLength(0);
  });

  it("a non-unit 768-dim vector is rejected with NON_UNIT_VECTOR before any SQL", async () => {
    const anchors = createPgAnchorStore(pool);
    const vector = new Float32Array(768);
    vector[0] = 3;
    vector[1] = 4; // norm 5 — well outside 1±0.05
    await expect(
      anchors.upsert(anchorRow("pg/anchors/non-unit", { vector })),
    ).rejects.toThrowError(
      expect.objectContaining({ name: "AsguardPgError", code: "NON_UNIT_VECTOR" }),
    );
    const landed = (await anchors.load("text")).filter(
      (candidate) => candidate.cluster === "pg/anchors/non-unit",
    );
    expect(landed).toHaveLength(0);
  });

  it("pack provenance round-trips — upsert with packId/packVersion, load returns them", async () => {
    const anchors = createPgAnchorStore(pool);
    await anchors.upsert(anchorRow("pg/anchors/provenance", {
      id: "pg:anchors:provenance",
      packId: "pg:packs:roundtrip",
      packVersion: "pg-v1",
    }));
    const packed = (await anchors.load("text")).find(
      (candidate) => candidate.cluster === "pg/anchors/provenance",
    );
    expect(packed?.packId).toBe("pg:packs:roundtrip");
    expect(packed?.packVersion).toBe("pg-v1");

    // a local row stores NULL provenance and loads back without it — the optional fields
    // stay unset, which is exactly what keeps the sweeps off consumer-local rows
    await anchors.upsert(anchorRow("pg/anchors/provenance-local", { id: "pg:anchors:provenance-local" }));
    const local = (await anchors.load("text")).find(
      (candidate) => candidate.cluster === "pg/anchors/provenance-local",
    );
    expect(local?.packId).toBeUndefined();
    expect(local?.packVersion).toBeUndefined();
  });

  it("removeByPack deletes the pack's rows — and NULL-version rows with the keepVersion spare", async () => {
    const anchors = createPgAnchorStore(pool);
    const pack = "pg:packs:sweep";
    await anchors.upsert(anchorRow("pg/anchors/sweep-keep", {
      id: "pg:anchors:sweep-keep", packId: pack, packVersion: "pg-v2",
    }));
    await anchors.upsert(anchorRow("pg/anchors/sweep-null", {
      id: "pg:anchors:sweep-null", packId: pack, packVersion: undefined,
    }));

    // version-less sweep: both rows of the pack go
    await anchors.removeByPack(pack);
    const afterSweep = (await anchors.load("text")).filter((row) => row.packId === pack);
    expect(afterSweep).toHaveLength(0);

    // keepVersion sweep: a NULL-version row of the pack is still deleted — `IS DISTINCT FROM`
    // treats NULL as "not the kept version", so a versioned re-seed cannot leave strays
    await anchors.upsert(anchorRow("pg/anchors/sweep-null", {
      id: "pg:anchors:sweep-null", packId: pack, packVersion: undefined,
    }));
    await anchors.removeByPack(pack, { keepVersion: "pg-v2" });
    expect(
      (await anchors.load("text")).filter((row) => row.id === "pg:anchors:sweep-null"),
    ).toHaveLength(0);
  });

  it("anchorFilter narrows in SQL — a store built with modelVersion m1 loads only m1 rows", async () => {
    await pool.query("TRUNCATE \"asguard\".asguard_anchors");
    const anchors = createPgAnchorStore(pool, { anchorFilter: { modelVersion: "pg-m1" } });
    await anchors.upsert(anchorRow("pg/anchors/filter-match", { modelVersion: "pg-m1" }));
    await anchors.upsert(anchorRow("pg/anchors/filter-other", { modelVersion: "pg-m2" }));

    const clusters = (await anchors.load("text")).map((row) => row.cluster);
    expect(clusters).toContain("pg/anchors/filter-match");
    expect(clusters).not.toContain("pg/anchors/filter-other");
  });

  // The live `<=>` cases. Each TRUNCATEs first — a ranking assertion is only exact over a
  // table it owns, and these run after the contract blocks, whose rows are still in place.
  // Vectors are unit 768-dim (the store's embedding pin) with strictly distinct cosines, so
  // the expected order is total and no tie band can hide a wrong ordering.

  /** A unit 768-dim vector at `degrees` from the query axis in the first plane, zeros elsewhere. */
  const vectorAt = (degrees: number): Float32Array => {
    const radians = (degrees * Math.PI) / 180;
    const vector = new Float32Array(768);
    vector[0] = Math.cos(radians);
    vector[1] = Math.sin(radians);
    return vector;
  };

  it("nearest orders by true cosine over the live vector column — known vectors, known similarities", async () => {
    await pool.query("TRUNCATE \"asguard\".asguard_anchors");
    const anchors = createPgAnchorStore(pool);
    const query = vectorAt(0);
    // four seeds at 0°, 60°, 90° and 180° — similarities 1, ½, 0 and −1, each a different
    // value, so the returned order is the assertion with nothing left to sort client-side
    for (const degrees of [0, 60, 90, 180]) {
      await anchors.upsert(anchorRow(`pg/anchors/nearest-${degrees}`, {
        id: `pg:anchors:nearest-${degrees}`,
        vector: vectorAt(degrees),
      }));
    }

    const nearest = await anchors.nearest!(query);

    expect(nearest.map((row) => row.id)).toEqual([
      "pg:anchors:nearest-0", // 1 — the query's own seed
      "pg:anchors:nearest-60", // ½
      "pg:anchors:nearest-90", // 0 — orthogonal
      "pg:anchors:nearest-180", // −1 — the exact opposite, last
    ]);
    expect(nearest[0]?.similarity).toBeCloseTo(1, 6);
    expect(nearest[1]?.similarity).toBeCloseTo(0.5, 6);
    expect(nearest[2]?.similarity).toBeCloseTo(0, 6);
    expect(nearest[3]?.similarity).toBeCloseTo(-1, 6);
    // the mapped row is a full anchor row: the embedding parsed back out of the column
    expect(nearest[0]?.vector).toBeInstanceOf(Float32Array);
    expect(nearest[0]?.vector).toHaveLength(768);
    expect(nearest[0]?.modality).toBe("text");
    expect(typeof nearest[0]?.similarity).toBe("number");
  });

  it("nearest truncates to `limit` — the port's default 5, an explicit k, and 0 yields []", async () => {
    await pool.query("TRUNCATE \"asguard\".asguard_anchors");
    const anchors = createPgAnchorStore(pool);
    const query = vectorAt(0);
    // seven seeds at 30° steps: cosines 1, 0.87, 0.5, 0, −0.5, −0.87, −1 — enough for the
    // default limit to bite, and a truncated prefix known exactly
    for (const degrees of [0, 30, 60, 90, 120, 150, 180]) {
      await anchors.upsert(anchorRow(`pg/anchors/limit-${degrees}`, {
        id: `pg:anchors:limit-${degrees}`,
        vector: vectorAt(degrees),
      }));
    }

    // no opts → the port's default of 5, nearest-first
    const byDefault = await anchors.nearest!(query);
    expect(byDefault).toHaveLength(5);
    expect(byDefault.map((row) => row.id)).toEqual([
      "pg:anchors:limit-0",
      "pg:anchors:limit-30",
      "pg:anchors:limit-60",
      "pg:anchors:limit-90",
      "pg:anchors:limit-120",
    ]);

    // an explicit k truncates to exactly the k nearest
    const top2 = await anchors.nearest!(query, { limit: 2 });
    expect(top2.map((row) => row.id)).toEqual(["pg:anchors:limit-0", "pg:anchors:limit-30"]);

    // 0 is a legitimate non-negative count — nothing comes back
    expect(await anchors.nearest!(query, { limit: 0 })).toEqual([]);
  });

  it("nearest on an empty table returns [] — no rows, no error", async () => {
    await pool.query("TRUNCATE \"asguard\".asguard_anchors");
    const anchors = createPgAnchorStore(pool);
    expect(await anchors.nearest!(vectorAt(0))).toEqual([]);
  });

  it("nearest scores a zero-norm query 0 — the port's zero-vector rule, honored before any <=>", async () => {
    await pool.query("TRUNCATE \"asguard\".asguard_anchors");
    const anchors = createPgAnchorStore(pool);
    for (const suffix of ["a", "b", "c"]) {
      await anchors.upsert(anchorRow(`pg/anchors/zeroq-${suffix}`, {
        id: `pg:anchors:zeroq-${suffix}`,
      }));
    }
    const zero = new Float32Array(768); // every component 0 — the embed leg's zero-vector case

    const nearest = await anchors.nearest!(zero, { limit: 2 });

    expect(nearest).toHaveLength(2); // LIMIT respected
    // every similarity STRICTLY 0: pgvector scores a zero operand NaN, so `1 - (0 <=> v)`
    // would come back NaN and fail both of these — the pre-SQL short-circuit is what makes
    // this green, never a CASE expression in the operator's shadow
    for (const row of nearest) {
      expect(Number.isNaN(row.similarity)).toBe(false);
      expect(row.similarity).toBe(0);
      expect(row.vector).toBeInstanceOf(Float32Array);
    }
    // the order the scan gives is consistent-but-unspecified — the port leaves it open, so
    // this case stays insensitive to it, exactly like the contract case on the memory arm
  });

  it("nearest has no guard layer — a wrong-dims query vector surfaces as PG_UNREACHABLE", async () => {
    const anchors = createPgAnchorStore(pool);
    // one row, so the `<=>` expression actually evaluates — on an empty table the operator
    // would never run and the wrong dims would pass silently
    await anchors.upsert(anchorRow("pg/anchors/nearest-dims", { id: "pg:anchors:nearest-dims" }));
    const wrongDims = new Float32Array(4).fill(0.5); // unit-length, 4 dims — the column is 768
    const failure = await anchors
      .nearest!(wrongDims)
      .then(() => null)
      .catch((err: unknown) => err);
    // unlike upsert's DIMENSION_MISMATCH guard, a query vector is a statement-level failure:
    // the server's dimension complaint wraps as PG_UNREACHABLE, the original error as cause
    expect(failure).toBeInstanceOf(AsguardPgError);
    expect((failure as AsguardPgError).code).toBe("PG_UNREACHABLE");
    expect((failure as Error).message).toMatch(/dimension/i);
    expect((failure as AsguardPgError).cause).toBeInstanceOf(Error);
  });

  it("a pool that cannot answer throws PG_UNREACHABLE with the original error as cause", async () => {
    // Nothing listens here, so the first query fails at connect time — the one path where a
    // store error is a transport failure rather than a data failure.
    const dead = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres",
      connectionTimeoutMillis: 1000,
    });
    try {
      const anchors = createPgAnchorStore(dead);
      const failures = await Promise.all([
        anchors.load("text").catch((err: unknown) => err),
        anchors
          .upsert(anchorRow("pg/anchors/unreachable", { id: "pg:anchors:unreachable" }))
          .catch((err: unknown) => err),
        anchors.remove("pg:anchors:unreachable").catch((err: unknown) => err),
        anchors.removeByPack("pg:packs:unreachable").catch((err: unknown) => err),
        anchors
          .removeByPack("pg:packs:unreachable", { keepVersion: "pg-v1" })
          .catch((err: unknown) => err),
        // nearest has no guard layer before its SQL, so a dead pool wraps the same way —
        // the docstring pins that a statement-level failure is PG_UNREACHABLE with the cause
        anchors.nearest!(anchorRow("pg/anchors/unreachable").vector).catch((err: unknown) => err),
      ]);
      for (const failure of failures) {
        expect(failure).toBeInstanceOf(AsguardPgError);
        expect((failure as AsguardPgError).code).toBe("PG_UNREACHABLE");
        expect((failure as AsguardPgError).cause).toBeInstanceOf(Error);
      }

      // The guards run BEFORE any SQL — against a dead pool a bad vector still reports the
      // vector, never the transport.
      const guarded = await anchors
        .upsert(anchorRow("pg/anchors/guarded", { vector: new Float32Array(4).fill(0.5) }))
        .catch((err: unknown) => err);
      expect(guarded).toBeInstanceOf(AsguardPgError);
      expect((guarded as AsguardPgError).code).toBe("DIMENSION_MISMATCH");
    } finally {
      await dead.end();
    }
  });
});

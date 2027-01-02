// The pg arm of the store contract for thresholdStore, plus the pg-specific behavior the port
// contract cannot see: the upsert (one row per agent, `updated_at` re-stamped), the DELETE
// behind `remove`, the per-agent rows, the error contract, and the schema guard. The pool
// belongs to THIS file, not `make`: the contract suite never closes a bundle, so the arm
// tears it down in afterAll.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createMemoryStores, type StoresBundle } from "@asguardjs/asguard-core";
import { AsguardPgError } from "../src/error";
import { createPgDriftStore } from "../src/pg-drift-store";
import { createPgModeStore } from "../src/pg-mode-store";
import { createPgThresholdStore } from "../src/pg-threshold-store";
import { provisionStores } from "../src/schema";
import { defineStoreContract } from "./contract-suite";
import { describePg, PG_URL } from "./pg-harness";

describePg("pg threshold store", () => {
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
   * A FRESH bundle per call: TRUNCATEs the threshold table alongside its two per-key siblings,
   * so the contract cases start from nothing; fresh memory references ride along for anchors
   * + sink, keeping "first id-less mint is anchor-1" true for the collision block.
   */
  const make = async (): Promise<StoresBundle> => {
    await pool.query(
      'TRUNCATE "asguard".asguard_thresholds, "asguard".asguard_agent_modes, "asguard".asguard_drift',
    );
    const references = createMemoryStores();
    return {
      ...references,
      modeStore: createPgModeStore(pool),
      driftStore: createPgDriftStore(pool),
      thresholdStore: createPgThresholdStore(pool),
    };
  };

  defineStoreContract("pg thresholds", () => make());

  /** The one row this case just wrote, keyed by its agent — the table's only shape here. */
  async function rowByAgent(agent: string): Promise<Record<string, unknown> | undefined> {
    const result = await pool.query<Record<string, unknown>>(
      'SELECT agent, llm_allow, llm_block, updated_at FROM "asguard".asguard_thresholds WHERE agent = $1',
      [agent],
    );
    return result.rows[0];
  }

  it("set twice leaves ONE row, bands replaced and updated_at re-stamped — the upsert, not an append", async () => {
    await pool.query('TRUNCATE "asguard".asguard_thresholds');
    const thresholds = createPgThresholdStore(pool);
    await thresholds.set("pg/thresholds/twice", { llmAllow: 0.85, llmBlock: 0.3 });
    const first = await rowByAgent("pg/thresholds/twice");
    expect(first?.updated_at).toBeInstanceOf(Date); // the DEFAULT and the write path both stamp it

    // a fresh clock reading, so "the timestamp moved" cannot be argued by an identical now()
    await new Promise((resolve) => setTimeout(resolve, 50));
    await thresholds.set("pg/thresholds/twice", { llmAllow: 0.9, llmBlock: 0.4 });

    const second = await rowByAgent("pg/thresholds/twice");
    expect(second?.llm_allow).toBeCloseTo(0.9, 5); // ON CONFLICT (agent) DO UPDATE replaced them
    expect(second?.llm_block).toBeCloseTo(0.4, 5);
    expect((second?.updated_at as Date).getTime()).toBeGreaterThan(
      (first?.updated_at as Date).getTime(),
    );
    // the read path sees the replacement too, and the count is still exactly one row
    const resolved = await thresholds.resolve("pg/thresholds/twice");
    expect(resolved?.llmAllow).toBeCloseTo(0.9, 5); // pg's `real` column rounds
    expect(resolved?.llmBlock).toBeCloseTo(0.4, 5);
    const count = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM "asguard".asguard_thresholds WHERE agent = $1',
      ["pg/thresholds/twice"],
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it("two agents are two rows with their own bands — the per-agent key, not one shared row", async () => {
    await pool.query('TRUNCATE "asguard".asguard_thresholds');
    const thresholds = createPgThresholdStore(pool);
    await thresholds.set("pg/thresholds/tight", { llmAllow: 0.6, llmBlock: 0.2 });
    await thresholds.set("pg/thresholds/loose", { llmAllow: 0.95, llmBlock: 0.6 });

    const tight = await thresholds.resolve("pg/thresholds/tight");
    expect(tight?.llmAllow).toBeCloseTo(0.6, 5);
    expect(tight?.llmBlock).toBeCloseTo(0.2, 5);
    const loose = await thresholds.resolve("pg/thresholds/loose");
    expect(loose?.llmAllow).toBeCloseTo(0.95, 5);
    expect(loose?.llmBlock).toBeCloseTo(0.6, 5);
    const rows = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM "asguard".asguard_thresholds WHERE agent IN ($1, $2)',
      ["pg/thresholds/tight", "pg/thresholds/loose"],
    );
    expect(rows.rows[0]?.n).toBe(2);
  });

  it("remove deletes the row outright — resolve undefined, nothing left in the table", async () => {
    await pool.query('TRUNCATE "asguard".asguard_thresholds');
    const thresholds = createPgThresholdStore(pool);
    await thresholds.set("pg/thresholds/removed", { llmAllow: 0.75, llmBlock: 0.25 });
    expect(await thresholds.resolve("pg/thresholds/removed")).toBeDefined();

    await thresholds.remove("pg/thresholds/removed");

    expect(await thresholds.resolve("pg/thresholds/removed")).toBeUndefined();
    expect(await thresholds.peek!("pg/thresholds/removed")).toBeUndefined();
    expect(await rowByAgent("pg/thresholds/removed")).toBeUndefined();
    // and settable again — remove is a DELETE, not a tombstone
    await thresholds.set("pg/thresholds/removed", { llmAllow: 0.8, llmBlock: 0.5 });
    const reset = await thresholds.resolve("pg/thresholds/removed");
    expect(reset?.llmAllow).toBeCloseTo(0.8, 5);
    expect(reset?.llmBlock).toBeCloseTo(0.5, 5);
  });

  it("remove of an unknown agent is a silent no-op — it resolves and deletes nothing", async () => {
    await pool.query('TRUNCATE "asguard".asguard_thresholds');
    const thresholds = createPgThresholdStore(pool);
    await expect(thresholds.remove("pg/thresholds/never-set")).resolves.toBeUndefined();
    const rows = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM "asguard".asguard_thresholds',
    );
    expect(rows.rows[0]?.n).toBe(0);
  });

  it("peek hands back the stored bands with their persisted updated_at", async () => {
    await pool.query('TRUNCATE "asguard".asguard_thresholds');
    const thresholds = createPgThresholdStore(pool);
    await thresholds.set("pg/thresholds/peeked", { llmAllow: 0.88, llmBlock: 0.35 });
    const peeked = await thresholds.peek!("pg/thresholds/peeked");
    expect(peeked?.llmAllow).toBeCloseTo(0.88, 5);
    expect(peeked?.llmBlock).toBeCloseTo(0.35, 5);
    expect(peeked?.updatedAt).toBeInstanceOf(Date);
    // an agent with no row peeks as undefined — no fallback lives in the raw read
    expect(await thresholds.peek!("pg/thresholds/never-peeked")).toBeUndefined();
  });

  it("list reads the whole table ordered by agent, orphans included", async () => {
    await pool.query('TRUNCATE "asguard".asguard_thresholds');
    const thresholds = createPgThresholdStore(pool);
    expect(await thresholds.list!()).toEqual([]); // an empty table lists empty

    await thresholds.set("pg/thresholds/zeta", { llmAllow: 0.85, llmBlock: 0.3 });
    await thresholds.set("pg/thresholds/alpha", { llmAllow: 0.75, llmBlock: 0.25 });
    // an agent no registry contains — exactly the row a registry-driven enumeration cannot see
    await thresholds.set("pg/thresholds/zzz-retired", { llmAllow: 0.9, llmBlock: 0.2 });

    const rows = await thresholds.list!();
    expect(rows.map((row) => row.agent)).toEqual([
      "pg/thresholds/alpha",      // ORDER BY agent, not insertion order
      "pg/thresholds/zeta",
      "pg/thresholds/zzz-retired",
    ]);
    expect(rows[0]?.llmAllow).toBeCloseTo(0.75, 5);
    expect(rows[0]?.llmBlock).toBeCloseTo(0.25, 5);
    expect(rows[0]?.updatedAt).toBeInstanceOf(Date);

    // remove takes the row out of the listing — the list tracks the table, not a snapshot
    await thresholds.remove("pg/thresholds/alpha");
    expect((await thresholds.list!()).map((row) => row.agent)).toEqual([
      "pg/thresholds/zeta",
      "pg/thresholds/zzz-retired",
    ]);
  });

  it("a custom schema moves the table and the statements — set, resolve, remove all qualified", async () => {
    const SCHEMA = "asguard_test_thresholds";
    // The schema belongs to THIS case (the ledger-read idiom): dropped on the way out, so the
    // shared test database keeps no inventory this suite did not provision.
    try {
      expect(await provisionStores(pool, { schema: SCHEMA })).toEqual({ ok: true });
      const thresholds = createPgThresholdStore(pool, { schema: SCHEMA });
      await thresholds.set("pg/thresholds/custom", { llmAllow: 0.8, llmBlock: 0.3 });

      const custom = await thresholds.resolve("pg/thresholds/custom");
      expect(custom?.llmAllow).toBeCloseTo(0.8, 5);
      expect(custom?.llmBlock).toBeCloseTo(0.3, 5);
      expect(
        (await pool.query<{ llm_allow: number }>(
          `SELECT llm_allow FROM "${SCHEMA}".asguard_thresholds WHERE agent = $1`,
          ["pg/thresholds/custom"],
        )).rows[0]?.llm_allow,
      ).toBeCloseTo(0.8, 5);
      // the default schema's table stays empty — the schema qualified the write, not a copy
      const elsewhere = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM "asguard".asguard_thresholds WHERE agent = $1',
        ["pg/thresholds/custom"],
      );
      expect(elsewhere.rows[0]?.n).toBe(0);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`).catch(() => {});
    }
  });

  it("a pool that cannot answer throws PG_UNREACHABLE with the original error as cause — every operation", async () => {
    // Nothing listens here: the first query fails at connect time.
    const dead = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres",
      connectionTimeoutMillis: 1000,
    });
    try {
      const thresholds = createPgThresholdStore(dead);
      const failures = await Promise.all([
        thresholds.resolve("pg/thresholds/unreachable").catch((err: unknown) => err),
        thresholds.peek!("pg/thresholds/unreachable").catch((err: unknown) => err),
        thresholds.list!().catch((err: unknown) => err),
        thresholds.set("pg/thresholds/unreachable", { llmAllow: 0.2, llmBlock: 0.1 }).catch(
          (err: unknown) => err,
        ),
        thresholds.remove("pg/thresholds/unreachable").catch((err: unknown) => err),
      ]);
      for (const failure of failures) {
        expect(failure).toBeInstanceOf(AsguardPgError);
        expect((failure as AsguardPgError).code).toBe("PG_UNREACHABLE");
        expect((failure as AsguardPgError).cause).toBeInstanceOf(Error);
      }
    } finally {
      await dead.end();
    }
  });

  it("an invalid schema name is refused at construction, before any pool access", () => {
    let attempts = 0;
    const poisoned = {
      query: async () => {
        attempts += 1;
        throw new Error("the schema guard must throw before the pool is touched");
      },
    } as unknown as Pool;

    // The constructor is synchronous: the throw is a caller-config error in the caller's
    // process, never a new AsguardPgError code.
    const failure = (() => {
      try {
        createPgThresholdStore(poisoned, { schema: "asguard; drop" });
        return null;
      } catch (err) {
        return err;
      }
    })();

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("asguard; drop");
    expect(failure).not.toBeInstanceOf(AsguardPgError);
    expect(attempts).toBe(0); // no statement — however hostile — ever reached the pool
  });
});

// describePg, not a bare describe: without ASGUARD_PG_TEST_URL this must SKIP with the rest
// of the file rather than reach for a database that was never promised
describePg("pg threshold store — peek on an agent that was never pinned", () => {
  it("peek is undefined for an unknown agent — the raw read, not a default", async () => {
    const pool = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    try {
      const store = createPgThresholdStore(pool);
      expect(await store.peek?.("thresholds/never-pinned")).toBeUndefined();
    } finally {
      await pool.end();
    }
  });
});

// The pg arm of the store contract for the two state ports that land first — modeStore and
// driftStore. The bundle handed to the suite composes: pg modes + drift (this task) over
// memory anchors + sink (still interim until Tasks 7-8, and already covered by the memory
// arm against the very same cases).
//
// The pool belongs to THIS file, not to `make`: the contract suite never closes a bundle
// (`StoresBundle` has no close), so the arm that owns the pool tears it down in afterAll —
// the exact discipline the suite header asks of an arm.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createMemoryStores, type GuardMode, type StoresBundle } from "@triptip-org/asguard-core";
import { AsguardPgError } from "../src/error";
import { createPgDriftStore } from "../src/pg-drift-store";
import { createPgModeStore } from "../src/pg-mode-store";
import { provisionStores } from "../src/schema";
import { defineStoreContract } from "./contract-suite";
import { describePg, PG_URL } from "./pg-harness";

describePg("pg mode + drift stores", () => {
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
   * two pg tables before returning. Fresh memory references ride along for anchors + sink,
   * which is what keeps "first id-less mint is anchor-1" true for the collision block.
   */
  const make = async (opts: { defaultMode?: GuardMode } = {}): Promise<StoresBundle> => {
    await pool.query("TRUNCATE \"asguard\".asguard_agent_modes, \"asguard\".asguard_drift");
    const references = createMemoryStores(opts);
    return {
      ...references,
      modeStore: createPgModeStore(pool, opts),
      driftStore: createPgDriftStore(pool),
    };
  };

  defineStoreContract("pg modes+drift", () => make());

  it("set twice leaves ONE row per agent, with updated_at stamped — the upsert, not an append", async () => {
    const modes = createPgModeStore(pool, {});
    await modes.set("pg/agent/twice", "enforce");
    await modes.set("pg/agent/twice", "enforce");

    const result = await pool.query<{ n: number; updated_at: Date }>(
      "SELECT count(*)::int AS n, max(updated_at) AS updated_at FROM \"asguard\".asguard_agent_modes WHERE agent = $1",
      ["pg/agent/twice"],
    );
    expect(result.rows[0]?.n).toBe(1); // ON CONFLICT (agent) DO UPDATE — one row, not two
    expect(result.rows[0]?.updated_at).toBeInstanceOf(Date); // and the write path stamps it
  });

  it("set of an unknown mode rejects — the CHECK constraint holds, and the failure is an AsguardPgError", async () => {
    const modes = createPgModeStore(pool, {});
    await expect(modes.set("pg/agent/bad-mode", "yolo" as GuardMode)).rejects.toBeInstanceOf(
      AsguardPgError,
    );
    // nothing partial landed: the agent is still unknown, so resolve falls back to the default
    await expect(modes.resolve("pg/agent/bad-mode")).resolves.toBe("shadow");
  });

  it("an unknown agent resolves to the defaultMode option the store was built with", async () => {
    const modes = createPgModeStore(pool, { defaultMode: "enforce" });
    await expect(modes.resolve("pg/agent/never-set")).resolves.toBe("enforce");
  });

  it("peek hands back the stored row with its updated_at — what only the raw read can give", async () => {
    const modes = createPgModeStore(pool, {});
    await modes.set("pg/agent/peek", "disabled");
    const peeked = await modes.peek!("pg/agent/peek");
    expect(peeked?.mode).toBe("disabled");
    // the column the port never exposed before: when this agent's mode was last written
    expect(peeked?.updatedAt).toBeInstanceOf(Date);
    // and an agent with no row peeks as undefined — the fallback is resolve's job, not peek's
    expect(await modes.peek!("pg/agent/never-peeked")).toBeUndefined();
  });

  it("unblock deletes the row outright — isBlocked false, streak gone, no row left", async () => {
    const drift = createPgDriftStore(pool);
    await drift.setStreak("pg/drift/unblock", 2);
    await drift.block("pg/drift/unblock", new Date(Date.now() + 60_000));
    expect(await drift.isBlocked("pg/drift/unblock")).toBe(true);

    await drift.unblock("pg/drift/unblock");

    expect(await drift.isBlocked("pg/drift/unblock")).toBe(false);
    expect(await drift.getStreak("pg/drift/unblock")).toBe(0);
    // the storage-level proof the port only implies: DELETE, not an UPDATE that nulls the
    // window — the row itself is gone
    const left = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM "asguard".asguard_drift WHERE identity_key = $1',
      ["pg/drift/unblock"],
    );
    expect(left.rows[0]?.n).toBe(0);
  });

  it("unblock of an unknown key is a no-op — it resolves and writes nothing", async () => {
    const drift = createPgDriftStore(pool);
    await expect(drift.unblock("pg/drift/never-blocked")).resolves.toBeUndefined();
    const rows = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM "asguard".asguard_drift WHERE identity_key = $1',
      ["pg/drift/never-blocked"],
    );
    expect(rows.rows[0]?.n).toBe(0);
  });

  it("listBlocked hands back the seeded rows — streaks, windows, and the absent blockedUntil", async () => {
    const drift = createPgDriftStore(pool);
    const windowA = new Date(Date.now() + 60_000);
    const windowB = new Date(Date.now() + 120_000);
    await drift.setStreak("pg/drift/list/both-a", 2);
    await drift.block("pg/drift/list/both-a", windowA);
    await drift.setStreak("pg/drift/list/both-b", 1);
    await drift.block("pg/drift/list/both-b", windowB);
    await drift.setStreak("pg/drift/list/streak-only", 4);

    // the scan promises no order, so the case sorts its own rows before comparing
    const mine = (await drift.listBlocked())
      .filter((row) => row.identityKey.startsWith("pg/drift/list/"))
      .sort((a, b) => a.identityKey.localeCompare(b.identityKey));
    expect(mine.map((row) => row.identityKey)).toEqual([
      "pg/drift/list/both-a",
      "pg/drift/list/both-b",
      "pg/drift/list/streak-only",
    ]);
    expect(mine[0]?.streak).toBe(2);
    expect(mine[0]?.blockedUntil).toEqual(windowA);
    expect(mine[1]?.streak).toBe(1);
    expect(mine[1]?.blockedUntil).toEqual(windowB);
    expect(mine[2]?.streak).toBe(4);
    // a row with a streak and no window: NO blockedUntil key, not a null
    expect("blockedUntil" in (mine[2] ?? {})).toBe(false);
  });

  it("a block-only row lists with streak 0 — the column's NOT NULL DEFAULT answers the degenerate case", async () => {
    const drift = createPgDriftStore(pool);
    await drift.block("pg/drift/list/block-only", new Date(Date.now() + 60_000));

    const mine = (await drift.listBlocked()).filter(
      (row) => row.identityKey === "pg/drift/list/block-only",
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]?.streak).toBe(0);
    expect(mine[0]?.blockedUntil).toBeInstanceOf(Date);
    // and the storage truth behind that 0: `block` never writes a streak — the DEFAULT does
    const seeded = await pool.query<{ streak: number }>(
      'SELECT streak FROM "asguard".asguard_drift WHERE identity_key = $1',
      ["pg/drift/list/block-only"],
    );
    expect(seeded.rows[0]?.streak).toBe(0);
  });

  it("a pool that cannot answer throws PG_UNREACHABLE with the original error as cause", async () => {
    // Nothing listens here, so the first query fails at connect time — the one path where a
    // store error is a transport failure rather than a data failure.
    const dead = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres",
      connectionTimeoutMillis: 1000,
    });
    try {
      const modeFailure = await createPgModeStore(dead, {})
        .resolve("pg/agent/unreachable")
        .catch((err: unknown) => err);
      expect(modeFailure).toBeInstanceOf(AsguardPgError);
      expect((modeFailure as AsguardPgError).code).toBe("PG_UNREACHABLE");
      expect((modeFailure as AsguardPgError).cause).toBeInstanceOf(Error);

      const driftFailure = await createPgDriftStore(dead)
        .getStreak("pg/identity/unreachable")
        .catch((err: unknown) => err);
      expect(driftFailure).toBeInstanceOf(AsguardPgError);
      expect((driftFailure as AsguardPgError).code).toBe("PG_UNREACHABLE");

      // the operator surface wraps the same way — the reset and the raw read both
      const unblockFailure = await createPgDriftStore(dead)
        .unblock("pg/identity/unreachable")
        .catch((err: unknown) => err);
      expect(unblockFailure).toBeInstanceOf(AsguardPgError);
      expect((unblockFailure as AsguardPgError).code).toBe("PG_UNREACHABLE");

      const listFailure = await createPgDriftStore(dead)
        .listBlocked()
        .catch((err: unknown) => err);
      expect(listFailure).toBeInstanceOf(AsguardPgError);
      expect((listFailure as AsguardPgError).code).toBe("PG_UNREACHABLE");
    } finally {
      await dead.end();
    }
  });
});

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
    } finally {
      await dead.end();
    }
  });
});

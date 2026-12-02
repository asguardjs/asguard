// Task 9's case: the verdicts ledger is telemetry, and telemetry has a lifetime. `runRetention`
// is the job that enforces it — one DELETE, parameterized by the window, counting what it
// removed via RETURNING. The cases pin the operator-visible halves of that contract: an
// explicit window deletes exactly the expired rows and nothing newer, the no-opts call
// defaults to the same 30 days, the days argument genuinely parameterizes the statement (an
// 11-day row dies to a 10-day window — a hardcoded 30 would leave it), and the factory's
// method is this job rather than the Task 4 stub.
//
// Rows enter through the real Task 8 sink and are aged by UPDATE on `ts` — the column the
// DELETE reads — so every case exercises the write path a consumer actually has. Isolation is
// the sink suite's discipline: TRUNCATE per case, read back by agent key, keys namespaced
// under pg-retention/* so nothing depends on vitest's execution order.
//
// The window-validation cases live in a plain `describe`, deliberately outside `describePg`:
// the guard must throw before the pool is touched, so these need no database at all — and
// keeping them un-gated means the guard holds even in a suite run with no pg configured.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createPgStores } from "../src/create-pg-stores";
import { createPgVerdictSink, type PgSinkInput } from "../src/pg-verdict-sink";
import { runRetention } from "../src/retention";
import { AsguardPgError } from "../src/error";
import { provisionStores } from "../src/schema";
import { describePg, PG_URL } from "./pg-harness";

/** A minimal verdict: only core's required `Verdict` fields plus the port's two identity keys. */
function minimalVerdict(overrides: Partial<PgSinkInput> = {}): PgSinkInput {
  return {
    action: "allow",
    confidence: 0.77,
    leg: "embed-text",
    modality: "text",
    latencyMs: 12,
    flagged: false,
    agent: "pg-retention/agent",
    identityKey: "pg-retention/identity",
    ...overrides,
  };
}

/** Age one row into the past — the only mutation a retention case needs beyond writing. */
function ageRow(pool: Pool, agent: string, days: number): Promise<unknown> {
  return pool.query("UPDATE \"asguard\".asguard_verdicts SET ts = now() - make_interval(days => $1) WHERE agent = $2", [
    days,
    agent,
  ]);
}

/** The agents still in the ledger, sorted — the survivors' complete story, no more. */
async function survivingAgents(pool: Pool): Promise<string[]> {
  const result = await pool.query<{ agent: string }>(
    "SELECT agent FROM \"asguard\".asguard_verdicts ORDER BY agent",
  );
  return result.rows.map((row) => row.agent);
}

describePg("pg retention", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    const status = await provisionStores(pool);
    if (!status.ok) throw new Error(`provisioning failed: ${status.error}`);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE \"asguard\".asguard_verdicts");
  });

  it("an explicit 30-day window deletes the 31- and 45-day rows — the fresh row survives", async () => {
    const sink = createPgVerdictSink(pool);
    await sink.write(minimalVerdict({ agent: "pg-retention/fresh" }));
    await sink.write(minimalVerdict({ agent: "pg-retention/31d" }));
    await sink.write(minimalVerdict({ agent: "pg-retention/45d" }));
    await ageRow(pool, "pg-retention/31d", 31);
    await ageRow(pool, "pg-retention/45d", 45);

    const result = await runRetention(pool, { verdictsDays: 30 });

    expect(result).toEqual({ deleted: 2 }); // exactly the expired rows, never the fresh one
    expect(await survivingAgents(pool)).toEqual(["pg-retention/fresh"]);
  });

  it("a no-opts call defaults to 30 days — the 31-day row goes, the fresh row stays", async () => {
    const sink = createPgVerdictSink(pool);
    await sink.write(minimalVerdict({ agent: "pg-retention/default-fresh" }));
    await sink.write(minimalVerdict({ agent: "pg-retention/default-expired" }));
    await ageRow(pool, "pg-retention/default-expired", 31);

    const result = await runRetention(pool);

    expect(result).toEqual({ deleted: 1 });
    expect(await survivingAgents(pool)).toEqual(["pg-retention/default-fresh"]);
  });

  it("the window is the caller's — a 10-day window takes an 11-day row and spares the fresh one", async () => {
    const sink = createPgVerdictSink(pool);
    await sink.write(minimalVerdict({ agent: "pg-retention/narrow-fresh" }));
    await sink.write(minimalVerdict({ agent: "pg-retention/narrow-11d" }));
    await ageRow(pool, "pg-retention/narrow-11d", 11);

    const result = await runRetention(pool, { verdictsDays: 10 });

    expect(result).toEqual({ deleted: 1 });
    expect(await survivingAgents(pool)).toEqual(["pg-retention/narrow-fresh"]);
  });

  it("the factory's runRetention delegates to the real job — a 10-day window through the bundle", async () => {
    await createPgVerdictSink(pool).write(minimalVerdict({ agent: "pg-retention/factory-11d" }));
    await ageRow(pool, "pg-retention/factory-11d", 11);

    const stores = await createPgStores({ pool });
    try {
      // The stub returned { deleted: 0 } unconditionally — this narrows to the real window.
      await expect(stores.runRetention({ verdictsDays: 10 })).resolves.toEqual({ deleted: 1 });
      expect(await survivingAgents(pool)).toEqual([]);
    } finally {
      await stores.close(); // injected pool — stays open for the other cases
    }
  });

  it("a pool that cannot answer rejects PG_UNREACHABLE with the original error as cause", async () => {
    // Nothing listens here, so the DELETE fails at connect time — the store-path error
    // contract, same as every other store in this package.
    const dead = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres",
      connectionTimeoutMillis: 1000,
    });
    try {
      const failure = await runRetention(dead, { verdictsDays: 30 })
        .then(() => null)
        .catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(AsguardPgError);
      expect((failure as AsguardPgError).code).toBe("PG_UNREACHABLE");
      expect((failure as AsguardPgError).cause).toBeInstanceOf(Error);
    } finally {
      await dead.end();
    }
  });
});

/**
 * A pool that must never be reached. Retention is the package's one unrecoverable-data-loss
 * API, so a bad window has to be refused in the caller's process, before any connection is
 * opened — the poisoned query fails the case loudly if the DELETE ever gets sent.
 */
function poisonedPool(): { pool: Pool; attempts: () => number } {
  let attempts = 0;
  const pool = {
    query: async () => {
      attempts += 1;
      throw new Error("the window guard must throw before the pool is touched");
    },
  } as unknown as Pool;
  return { pool, attempts: () => attempts };
}

describe("retention window validation", () => {
  it("a negative window throws before any pool access — no connection is opened, nothing is deleted", async () => {
    const { pool, attempts } = poisonedPool();

    const failure = await runRetention(pool, { verdictsDays: -1 })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("-1");
    expect((failure as Error).message).toContain("positive integer");
    expect(attempts()).toBe(0); // the guard preceded connection — `ts < now() + 1 day` never ran
  });

  it("a fractional window throws — a non-integer day count must not surface later as a pg cast error", async () => {
    const { pool, attempts } = poisonedPool();

    const failure = await runRetention(pool, { verdictsDays: 0.5 })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("0.5");
    expect(attempts()).toBe(0);
  });

  it("zero days throws with the minimum-window message — keep-nothing deletes the whole ledger", async () => {
    const { pool, attempts } = poisonedPool();

    const failure = await runRetention(pool, { verdictsDays: 0 })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("minimum window 1 day");
    expect(attempts()).toBe(0);
  });
});

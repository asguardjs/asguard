// The ledger read surface: `ledgerStats` (the three operational buckets + byLeg) and
// `recentVerdicts` (the newest-first feed). Both are PURE READS over the frozen verdicts
// table — no DDL, no write path — and both carry the read-side privacy rule: the SELECT
// column lists and the returned shapes name no raw text.
//
// Rows enter through the real Task 8 sink, so every case exercises the write path a
// consumer actually has — the same discipline as the retention suite. Isolation is the
// sink suite's discipline too: TRUNCATE per case, agents namespaced under ledger-read/*
// so nothing depends on vitest's execution order.
//
// The load-bearing case is the first one: a shadow session's ledger holds rows whose
// LITERAL action is always `allow` (shadow never writes a deflection), so a literal-action
// bucketing reads `allowed: 3, deflected: 0` on that seed. The buckets are therefore pinned
// on the effective action — `COALESCE(original_action, action)`, ruling 3 — and the seed is
// built so a wrong implementation fails loudly rather than coincidentally passing.
//
// The argument-validation cases live in a plain `describe`, deliberately outside
// `describePg`: the schema and limit guards must throw before the pool is touched, so these
// need no database at all — and keeping them un-gated means the guards hold even in a suite
// run with no pg configured.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import type { PgDeps } from "../src/create-pg-stores";
import { createPgVerdictSink, type PgSinkInput } from "../src/pg-verdict-sink";
import { AsguardPgError } from "../src/error";
import { provisionVerdicts } from "../src/schema";
import { ledgerStats, recentVerdicts } from "../src/ledger-read";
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
    agent: "ledger-read/agent",
    identityKey: "ledger-read/identity",
    ...overrides,
  };
}

/** Seed one row through the REAL sink — the read surface never sees a hand-written INSERT. */
async function seed(pool: Pool, overrides: Partial<PgSinkInput> = {}, schema?: string): Promise<void> {
  await createPgVerdictSink(pool, schema ? { schema } : {}).write(minimalVerdict(overrides));
}

/** Separate two writes on the clock — `ts` is now() at transaction start, per statement. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A pool that must never be reached: the guards throw in the caller's process, pre-connection. */
function poisonedPool(): { deps: PgDeps; attempts: () => number } {
  let attempts = 0;
  const pool = {
    query: async () => {
      attempts += 1;
      throw new Error("the guard must throw before the pool is touched");
    },
  } as unknown as Pool;
  return { deps: { pool }, attempts: () => attempts };
}

/** The second schema the custom-schema case reads from — a plain identifier, as the guard demands. */
const CUSTOM_SCHEMA = "asguard_ledger_read";

describePg("ledger read surface", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    const status = await provisionVerdicts(pool);
    if (!status.ok) throw new Error(`provisioning failed: ${status.error}`);
    const custom = await provisionVerdicts(pool, CUSTOM_SCHEMA);
    if (!custom.ok) throw new Error(`custom-schema provisioning failed: ${custom.error}`);
  });

  afterAll(async () => {
    // The custom schema belongs to this suite and this suite only — it is provisioned in
    // beforeAll and dropped here, so the shared test database never keeps a second copy of
    // the ledger lying around between runs.
    await pool.query(`DROP SCHEMA IF EXISTS "${CUSTOM_SCHEMA}" CASCADE`).catch(() => {});
    await pool.end();
  });

  // Fresh state per case, in BOTH schemas the suite reads — the custom-schema case writes to
  // its own table, and a case that counts must never inherit another case's rows.
  beforeEach(async () => {
    await pool.query(`TRUNCATE "asguard".asguard_verdicts, "${CUSTOM_SCHEMA}".asguard_verdicts`);
  });

  it("a shadow session reads shadow-correct buckets — total 3, allowed 2, deflected 1, ambiguous 1", async () => {
    // Every row below carries literal action `allow`: that is what shadow actually writes
    // (the deflection survives only as original_action). The one would-have-redirect carries
    // embed_band `ambiguous`. If the buckets read the literal column, this seed reports
    // allowed 3 / deflected 0 — which is exactly the lie ruling 3 forbids.
    await seed(pool, {
      leg: "embed-text",
      flagged: true,
      bands: { embedBand: "ambiguous", simIn: 0.42, simOut: 0.58 },
      signals: { originalAction: "redirect" },
      agent: "ledger-read/shadow-redirect",
    });
    await seed(pool, { leg: "orchestrator", agent: "ledger-read/plain-1" });
    await seed(pool, { leg: "orchestrator", agent: "ledger-read/plain-2" });

    const summary = await ledgerStats({ pool });

    expect(summary).toEqual({
      total: 3,
      allowed: 2,
      deflected: 1,
      ambiguous: 1,
      byLeg: { "embed-text": 1, orchestrator: 2 },
    });
  });

  it("literal deflections bucket under redirect, and block counts as deflected too", async () => {
    // The enforce-posture rows the shadow case deliberately leaves out: a redirect and a
    // block that were never rewritten (original_action NULL — the column is the shadow
    // artifact), plus the same shadow shape for comparison.
    await seed(pool, { action: "allow", leg: "orchestrator", agent: "ledger-read/literal-allow" });
    await seed(pool, {
      action: "redirect",
      leg: "decisions",
      reason: "OFF_TOPIC",
      agent: "ledger-read/literal-redirect",
    });
    await seed(pool, {
      action: "block",
      leg: "drift",
      reason: "DRIFT_BLOCK",
      agent: "ledger-read/literal-block",
    });
    await seed(pool, {
      leg: "orchestrator",
      flagged: true,
      bands: { embedBand: "pass" },
      signals: { originalAction: "block" },
      agent: "ledger-read/shadow-block",
    });

    const summary = await ledgerStats({ pool });

    expect(summary).toEqual({
      total: 4,
      allowed: 1,
      deflected: 3, // redirect literal + block literal + the would-have-block
      ambiguous: 0,
      byLeg: { decisions: 1, drift: 1, orchestrator: 2 },
    });
  });

  it("ambiguous is a subset measure — an allowed row with an ambiguous band counts in both", async () => {
    await seed(pool, { bands: { embedBand: "ambiguous" }, agent: "ledger-read/ambiguous-allow" });

    const summary = await ledgerStats({ pool });

    expect(summary).toEqual({
      total: 1,
      allowed: 1,
      deflected: 0,
      ambiguous: 1, // the band bucket, NOT a third exclusive pile
      byLeg: { "embed-text": 1 },
    });
  });

  it("an empty ledger reads as zeros with an empty byLeg — and the feed is empty", async () => {
    expect(await ledgerStats({ pool })).toEqual({
      total: 0,
      allowed: 0,
      deflected: 0,
      ambiguous: 0,
      byLeg: {},
    });
    expect(await recentVerdicts({ pool })).toEqual([]);
  });

  it("recentVerdicts is newest-first, carries the effective action, and exposes exactly ten fields — no raw text", async () => {
    await seed(pool, { leg: "orchestrator", agent: "ledger-read/oldest" });
    await pause(5);
    await seed(pool, {
      action: "redirect",
      leg: "decisions",
      flagged: true,
      reason: "OFF_TOPIC",
      bands: { decisionsP: 0.98 },
      agent: "ledger-read/middle",
    });
    await pause(5);
    await seed(pool, {
      leg: "embed-text",
      flagged: true,
      latencyMs: 34,
      bands: { embedBand: "ambiguous" },
      signals: { originalAction: "redirect" },
      agent: "ledger-read/newest",
    });

    const rows = await recentVerdicts({ pool });

    // Newest first, no argument: the only order the feed promises.
    expect(rows.map((row) => row.agent)).toEqual([
      "ledger-read/newest",
      "ledger-read/middle",
      "ledger-read/oldest",
    ]);

    // The shadow row buckets (and reports) its ORIGINAL intent, and carries the artifact column
    // alongside it; the literal rows carry a null original.
    const newest = rows[0]!;
    expect(newest.action).toBe("redirect"); // effective — the literal column said allow
    expect(newest.originalAction).toBe("redirect");
    expect(newest.embedBand).toBe("ambiguous");
    expect(newest.flagged).toBe(true);
    expect(newest.leg).toBe("embed-text");
    expect(newest.latencyMs).toBe(34);
    expect(newest.ts).toBeInstanceOf(Date);
    expect(newest.identityKey).toBe("ledger-read/identity");

    const middle = rows[1]!;
    expect(middle.action).toBe("redirect"); // literal — nothing was rewritten
    expect(middle.originalAction).toBeNull();
    expect(middle.decisionsP).toBeCloseTo(0.98, 5); // float4 column — never compared exactly

    const oldest = rows[2]!;
    expect(oldest.action).toBe("allow");
    expect(oldest.originalAction).toBeNull();
    expect(oldest.embedBand).toBeNull();
    expect(oldest.decisionsP).toBeNull();

    // The privacy pin, by shape: every returned row carries EXACTLY these ten fields and
    // nothing else — a `content`/`text`/`utterance`/`message` key (or any other stowaway)
    // fails this list, because the ledger has nowhere for a user's words and the read
    // surface must not invent one.
    const expectedKeys = [
      "action", "agent", "decisionsP", "embedBand", "flagged",
      "identityKey", "latencyMs", "leg", "originalAction", "ts",
    ].sort();
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(expectedKeys);
    }
  });

  it("limit is respected — default 10, an explicit limit truncates, zero yields nothing", async () => {
    for (let i = 0; i < 12; i += 1) {
      await seed(pool, { agent: `ledger-read/limit-${String(i).padStart(2, "0")}` });
      await pause(3); // distinct ts values, so "the last N written" is well-defined
    }

    expect(await recentVerdicts({ pool })).toHaveLength(10); // the default, not "everything"
    const three = await recentVerdicts({ pool }, { limit: 3 });
    expect(three.map((row) => row.agent)).toEqual([
      "ledger-read/limit-11",
      "ledger-read/limit-10",
      "ledger-read/limit-09",
    ]);
    expect(await recentVerdicts({ pool }, { limit: 0 })).toEqual([]);
  });

  it("a custom schema reads ITS tables — the default schema's ledger stays out of the answer", async () => {
    await seed(pool, { agent: "ledger-read/custom-1" }, CUSTOM_SCHEMA);
    await seed(pool, { agent: "ledger-read/custom-2", leg: "decisions" }, CUSTOM_SCHEMA);

    const summary = await ledgerStats({ pool }, { schema: CUSTOM_SCHEMA });
    expect(summary).toEqual({
      total: 2,
      allowed: 2,
      deflected: 0,
      ambiguous: 0,
      byLeg: { "embed-text": 1, decisions: 1 },
    });
    expect((await recentVerdicts({ pool }, { schema: CUSTOM_SCHEMA })).map((r) => r.agent)).toEqual([
      "ledger-read/custom-2",
      "ledger-read/custom-1",
    ]);

    // The default ledger was truncated for this case and this case wrote nothing to it: the
    // numbers above came from the custom schema, not from a table that happens to share a name.
    expect((await ledgerStats({ pool })).total).toBe(0);
  });

  it("the connectionString inlet resolves its own pool — same ledger, one call, no leak", async () => {
    await seed(pool, { agent: "ledger-read/inlet" });

    // The dual inlet is the factory's contract: a caller with only a URL never builds a Pool.
    expect(await ledgerStats({ connectionString: PG_URL as string })).toEqual({
      total: 1,
      allowed: 1,
      deflected: 0,
      ambiguous: 0,
      byLeg: { "embed-text": 1 },
    });
    expect(await recentVerdicts({ connectionString: PG_URL as string })).toHaveLength(1);
  });

  it("a pool that cannot answer rejects PG_UNREACHABLE with the original error as cause", async () => {
    // Nothing listens here, so both reads fail at connect time — the store-path error
    // contract, same as every other path in this package.
    const dead = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres",
      connectionTimeoutMillis: 1000,
    });
    try {
      for (const read of [
        () => ledgerStats({ pool: dead }),
        () => recentVerdicts({ pool: dead }),
      ]) {
        const failure = await read().then(() => null).catch((err: unknown) => err);
        expect(failure).toBeInstanceOf(AsguardPgError);
        expect((failure as AsguardPgError).code).toBe("PG_UNREACHABLE");
        expect((failure as AsguardPgError).cause).toBeInstanceOf(Error);
      }
    } finally {
      await dead.end();
    }
  });
});

/**
 * The caller-config guards, un-gated: both must refuse a bad schema or a bad limit BEFORE the
 * pool is touched — no connection is opened, nothing is queried — and refuse it as a plain
 * `Error`, never an `AsguardPgError` (the five-code taxonomy describes transport failures,
 * and these never reached Postgres). The poisoned pool fails the case loudly if a guard ever
 * grows a connection attempt.
 */
describe("ledger read argument validation", () => {
  it("a non-identifier schema throws before any pool access — on both reads", async () => {
    const { deps, attempts } = poisonedPool();
    for (const schema of ['asguard"; DROP SCHEMA', "asguard ledger"]) {
      for (const read of [
        () => ledgerStats(deps, { schema }),
        () => recentVerdicts(deps, { schema }),
      ]) {
        const failure = await read().then(() => null).catch((err: unknown) => err);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(AsguardPgError);
        // the schema guard's own message — the read surface reuses it, never forks it
        expect((failure as Error).message).toContain("schema must match");
      }
    }
    expect(attempts()).toBe(0); // four refusals, zero round trips
  });

  it("a negative or fractional limit throws before any pool access", async () => {
    const { deps, attempts } = poisonedPool();
    for (const limit of [-1, 1.5]) {
      const failure = await recentVerdicts(deps, { limit })
        .then(() => null)
        .catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(AsguardPgError);
      expect((failure as Error).message).toContain("limit");
      expect((failure as Error).message).toContain(String(limit));
    }
    expect(attempts()).toBe(0);
  });

  it("limit 0 is a legal argument — a guard on the value, not on emptiness", async () => {
    const { deps, attempts } = poisonedPool();
    // The guard admits 0 (an empty feed is a coherent answer); the poisoned pool still proves
    // no connection was opened here — this case is about admission, not about rows.
    await recentVerdicts(deps, { limit: 0 }).catch(() => "the poisoned pool rejects the query");
    expect(attempts()).toBe(1);
  });
});

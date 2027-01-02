// The ledger read surface. Rows enter through the real sink, TRUNCATEd per case; the first
// case pins the buckets on the EFFECTIVE action — `COALESCE(original_action, action)` — since
// a shadow ledger is literally all `allow`. Validation guards run un-gated, no database needed.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import type { PgDeps } from "../src/create-pg-stores";
import { createPgAnchorStore } from "../src/pg-anchor-store";
import { createPgVerdictSink, type PgSinkInput } from "../src/pg-verdict-sink";
import { AsguardPgError } from "../src/error";
import { provisionAnchors, provisionVerdicts } from "../src/schema";
import { corpusModelVersions, getVerdict, judgePairRows, ledgerStats, recentVerdicts } from "../src/ledger-read";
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

/**
 * 768 dims; components chosen to survive float4 storage tightly — 1 and 0.5 are exact,
 * 0.123456 parses back within float32 epsilon. The column pins dimension, not unit length
 * (the unit pin belongs to the anchors corpus), so this vector need not be normalized.
 */
function verdictVector(): Float32Array {
  const vector = new Float32Array(768);
  vector[0] = 1;
  vector[1] = 0.123456;
  vector[767] = 0.5;
  return vector;
}

/** The anchors-corpus fixture: norm exactly 1, so the anchor store's unit-length guard admits it. */
function unitVector768(): Float32Array {
  const vector = new Float32Array(768);
  vector[0] = 1;
  return vector;
}

/** The exact key set of a `VerdictRecord` — the seventeen `LedgerRow` fields plus four row-only extras. */
const RECORD_KEYS = [
  "action", "agent", "confidence", "decisionsBand", "decisionsP", "embedBand", "embedModel",
  "embedding", "flagged", "id", "identityKey", "lang", "latencyMs", "leg", "messageId",
  "modality", "originalAction", "sessionId", "ts", "v2Band", "v2P",
].sort();

/**
 * The id pg minted for a seeded row, via a bare SELECT — which surfaces what the mapping
 * relies on: node-postgres returns bigint as text, and the read widens it to a number.
 */
async function idByAgent(pool: Pool, agent: string, schema?: string): Promise<number> {
  const table = schema ? `"${schema}".asguard_verdicts` : `"asguard".asguard_verdicts`;
  const result = await pool.query<{ id: string }>(`SELECT id FROM ${table} WHERE agent = $1`, [agent]);
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error(`no seeded verdict row for ${agent}`);
  return Number(id);
}

/**
 * Seed one anchor through the REAL store, so the stamps `corpusModelVersions` returns are
 * ones a caller actually upserted; explicit ids keep rows off the mint counter.
 */
async function seedAnchor(
  pool: Pool,
  spec: { id: string; modelVersion: string },
  schema?: string,
): Promise<void> {
  await createPgAnchorStore(pool, schema ? { schema } : {}).upsert({
    id: spec.id,
    cluster: `ledger-read/${spec.id}`,
    utterance: "ledger-read corpus row",
    vector: unitVector768(),
    corpusVersion: "ledger-read-c1",
    modelVersion: spec.modelVersion,
    modality: "text",
  });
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
    const anchors = await provisionAnchors(pool);
    if (!anchors.ok) throw new Error(`anchors provisioning failed: ${anchors.error}`);
    const custom = await provisionVerdicts(pool, CUSTOM_SCHEMA);
    if (!custom.ok) throw new Error(`custom-schema provisioning failed: ${custom.error}`);
    const customAnchors = await provisionAnchors(pool, CUSTOM_SCHEMA);
    if (!customAnchors.ok) {
      throw new Error(`custom-schema anchors provisioning failed: ${customAnchors.error}`);
    }
  });

  afterAll(async () => {
    // The custom schema belongs to this suite — provisioned in beforeAll, dropped here.
    await pool.query(`DROP SCHEMA IF EXISTS "${CUSTOM_SCHEMA}" CASCADE`).catch(() => {});
    await pool.end();
  });

  // Fresh state per case, in BOTH schemas — a case that counts must never inherit rows.
  beforeEach(async () => {
    await pool.query(
      `TRUNCATE "asguard".asguard_verdicts, "${CUSTOM_SCHEMA}".asguard_verdicts,` +
        ` "asguard".asguard_anchors, "${CUSTOM_SCHEMA}".asguard_anchors`,
    );
  });

  it("a shadow session reads shadow-correct buckets — total 3, allowed 2, deflected 1, ambiguous 1", async () => {
    // Every row carries literal action `allow` — what shadow actually writes; the deflection
    // survives only as original_action. Literal bucketing would read allowed 3 / deflected 0.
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

    expect(summary).toMatchObject({
      total: 3,
      allowed: 2,
      deflected: 1,
      ambiguous: 1,
      failedOpen: 0, // none of these fixtures failed open — the count is a real zero, not a default
      byLeg: { "embed-text": 1, orchestrator: 2 },
    });
  });

  it("literal deflections bucket under redirect, and block counts as deflected too", async () => {
    // Enforce-posture rows: never rewritten (original_action NULL), plus one shadow shape.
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

    expect(summary).toMatchObject({
      total: 4,
      allowed: 1,
      deflected: 3, // redirect literal + block literal + the would-have-block
      ambiguous: 0,
      failedOpen: 0,
      byLeg: { decisions: 1, drift: 1, orchestrator: 2 },
    });
  });

  it("ambiguous is a subset measure — an allowed row with an ambiguous band counts in both", async () => {
    await seed(pool, { bands: { embedBand: "ambiguous" }, agent: "ledger-read/ambiguous-allow" });

    const summary = await ledgerStats({ pool });

    expect(summary).toMatchObject({
      total: 1,
      allowed: 1,
      deflected: 0,
      ambiguous: 1, // the band bucket, NOT a third exclusive pile
      failedOpen: 0,
      byLeg: { "embed-text": 1 },
    });
  });

  it("an empty ledger reads as zeros with an empty byLeg — and the feed is empty", async () => {
    expect(await ledgerStats({ pool })).toMatchObject({
      total: 0,
      allowed: 0,
      deflected: 0,
      ambiguous: 0,
      failedOpen: 0,
      byLeg: {},
    });
    expect(await recentVerdicts({ pool })).toEqual([]);
  });

  it("recentVerdicts is newest-first, carries the effective action, and exposes exactly seventeen fields — no raw text", async () => {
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
      sessionId: "s-feed",
      agent: "ledger-read/newest",
    });

    const rows = await recentVerdicts({ pool });

    expect(rows.map((row) => row.agent)).toEqual([
      "ledger-read/newest",
      "ledger-read/middle",
      "ledger-read/oldest",
    ]);

    // The shadow row reports its original intent; the literal rows carry a null original.
    const newest = rows[0]!;
    expect(newest.action).toBe("redirect"); // effective — the literal column said allow
    expect(newest.originalAction).toBe("redirect");
    expect(newest.embedBand).toBe("ambiguous");
    expect(newest.flagged).toBe(true);
    expect(newest.leg).toBe("embed-text");
    expect(newest.latencyMs).toBe(34);
    expect(newest.ts).toBeInstanceOf(Date);
    expect(newest.identityKey).toBe("ledger-read/identity");
    expect(newest.sessionId).toBe("s-feed"); // mapped from session_id, verbatim
    expect(newest.modality).toBe("text");
    expect(newest.confidence).toBeCloseTo(0.77, 5);

    const middle = rows[1]!;
    expect(middle.action).toBe("redirect"); // literal — nothing was rewritten
    expect(middle.originalAction).toBeNull();
    expect(middle.decisionsP).toBeCloseTo(0.98, 5); // float4 column — never compared exactly
    expect(middle.decisionsBand).toBeNull(); // the row banded without naming a band
    expect(middle.sessionId).toBeNull(); // the row carries no session, the field still exists

    const oldest = rows[2]!;
    expect(oldest.action).toBe("allow");
    expect(oldest.originalAction).toBeNull();
    expect(oldest.embedBand).toBeNull();
    expect(oldest.decisionsP).toBeNull();
    expect(oldest.sessionId).toBeNull();
    expect(oldest.v2P).toBeNull(); // no v2 twin ran on this verdict
    expect(oldest.v2Band).toBeNull();

    // Privacy pin, by shape: exactly these seventeen fields — any stowaway key (`content`,
    // `utterance`, …) fails, because the ledger has nowhere for a user's words.
    const expectedKeys = [
      "action", "agent", "confidence", "decisionsBand", "decisionsP", "embedBand", "flagged",
      "id", "identityKey", "latencyMs", "leg", "modality", "originalAction", "sessionId", "ts",
      "v2Band", "v2P",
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

  // The feed's identity and scoping: every row names its ledger row, and a caller can ask for
  // one session's slice without losing the feed's ordering rules.
  describe("recentVerdicts — id and session filter", () => {
    it("feed rows carry an integer id equal to the row PK", async () => {
      await seed(pool, { agent: "ledger-read/feed-id/one" });
      await pause(5);
      await seed(pool, { agent: "ledger-read/feed-id/two", leg: "decisions" });

      const rows = await recentVerdicts({ pool });

      expect(rows).toHaveLength(2);
      // bigint reaches node-postgres as text; the feed hands back the WIDE form — a number,
      // not the raw column — and it is the row's actual identity PK.
      const pkByAgent = new Map<string, number>();
      for (const agent of ["ledger-read/feed-id/one", "ledger-read/feed-id/two"]) {
        pkByAgent.set(agent, await idByAgent(pool, agent));
      }
      for (const row of rows) {
        expect(typeof row.id).toBe("number");
        expect(Number.isInteger(row.id)).toBe(true);
        expect(row.id).toBeGreaterThan(0);
        expect(row.id).toBe(pkByAgent.get(row.agent));
      }
    });

    it("sessionId filter returns only that session's rows, newest first", async () => {
      // Interleaved sessions: the filter must pick s1's rows out of a mixed feed.
      await seed(pool, { sessionId: "s1", agent: "ledger-read/sess/one-oldest" });
      await pause(5);
      await seed(pool, { sessionId: "s2", agent: "ledger-read/sess/two-a" });
      await pause(5);
      await seed(pool, { sessionId: "s1", agent: "ledger-read/sess/one-middle" });
      await pause(5);
      await seed(pool, { sessionId: "s2", agent: "ledger-read/sess/two-b" });
      await pause(5);
      await seed(pool, { sessionId: "s1", agent: "ledger-read/sess/one-newest" });

      const rows = await recentVerdicts({ pool }, { sessionId: "s1" });

      expect(rows.map((row) => row.agent)).toEqual([
        "ledger-read/sess/one-newest",
        "ledger-read/sess/one-middle",
        "ledger-read/sess/one-oldest",
      ]);
      expect(rows.every((row) => row.sessionId === "s1")).toBe(true);
      // The untouched feed still carries both sessions — the filter scoped THIS read only.
      expect(await recentVerdicts({ pool })).toHaveLength(5);
    });

    it("rows sharing a ts read in id DESC order — the tiebreak, forced by pinning one instant", async () => {
      await seed(pool, { sessionId: "s-tie", agent: "ledger-read/sess/tie-lower-id" });
      await pause(5);
      await seed(pool, { sessionId: "s-tie", agent: "ledger-read/sess/tie-higher-id" });

      // The real sink cannot mint a tie (one transaction per row, `ts` = that transaction's
      // now()), so this fixture pins both rows to a single instant — one statement, one
      // transaction, one now(). With the clock out of the picture, only the `id DESC`
      // tiebreak can order them.
      await pool.query(`UPDATE "asguard".asguard_verdicts SET ts = now() WHERE session_id = 's-tie'`);

      const rows = await recentVerdicts({ pool }, { sessionId: "s-tie" });

      expect(rows.map((row) => row.agent)).toEqual([
        "ledger-read/sess/tie-higher-id", // minted second, so the higher id — reads first
        "ledger-read/sess/tie-lower-id",
      ]);
    });

    it("absent sessionId reads the unfiltered feed", async () => {
      await seed(pool, { sessionId: "s1", agent: "ledger-read/sess/unfiltered-a" });
      await pause(5);
      await seed(pool, { sessionId: "s2", agent: "ledger-read/sess/unfiltered-b" });
      await pause(5);
      await seed(pool, { agent: "ledger-read/sess/unfiltered-null" }); // sessionless write

      const rows = await recentVerdicts({ pool });

      expect(rows.map((row) => row.agent)).toEqual([
        "ledger-read/sess/unfiltered-null",
        "ledger-read/sess/unfiltered-b",
        "ledger-read/sess/unfiltered-a",
      ]);
      expect(rows[0]!.sessionId).toBeNull(); // the NULL session rides through, unmapped
    });

    it("empty-string sessionId matches nothing", async () => {
      await seed(pool, { sessionId: "s1", agent: "ledger-read/sess/empty-s1" });
      await seed(pool, { agent: "ledger-read/sess/empty-null" });

      // '' is PRESENT, so it rides to pg as a verbatim '' — no write ever stores it, so [].
      expect(await recentVerdicts({ pool }, { sessionId: "" })).toEqual([]);
    });

    it("limit 0 with a filter is a valid empty page", async () => {
      await seed(pool, { sessionId: "s1", agent: "ledger-read/sess/limit-zero" });

      expect(await recentVerdicts({ pool }, { sessionId: "s1", limit: 0 })).toEqual([]);
    });
  });

  it("getVerdict returns the full record — the seventeen LedgerRow fields plus lang, messageId, and the round-tripped embedding with its stamp", async () => {
    await seed(pool, {
      leg: "embed-text",
      flagged: true,
      bands: { embedBand: "pass", simIn: 0.91, decisionsP: 0.63 },
      signals: { originalAction: "redirect" }, // a shadow row: the effective action is what the record reports
      embedding: { vector: verdictVector(), modelVersion: "ledger-read-m1" },
      messageId: "m-9",
      lang: "en",
      sessionId: "s-record",
      agent: "ledger-read/by-id-embedded",
    });

    const record = await getVerdict({ pool }, await idByAgent(pool, "ledger-read/by-id-embedded"));
    expect(record).toBeDefined();

    // The seventeen `LedgerRow` fields, carrying the same semantics the feed promises.
    expect(record!.ts).toBeInstanceOf(Date);
    expect(record!.agent).toBe("ledger-read/by-id-embedded");
    expect(record!.identityKey).toBe("ledger-read/identity");
    expect(record!.action).toBe("redirect"); // effective — the literal column said allow
    expect(record!.originalAction).toBe("redirect");
    expect(record!.leg).toBe("embed-text");
    expect(record!.flagged).toBe(true);
    expect(record!.embedBand).toBe("pass");
    expect(record!.decisionsP).toBeCloseTo(0.63, 5);
    expect(record!.latencyMs).toBe(12);
    expect(record!.sessionId).toBe("s-record");

    expect(record!.id).toBeGreaterThan(0);
    expect(record!.embedModel).toBe("ledger-read-m1");
    expect(record!.lang).toBe("en");
    expect(record!.messageId).toBe("m-9");

    // pgvector stores float4 — compared within tolerance.
    expect(record!.embedding).toBeDefined();
    expect(record!.embedding!.vector).toBeInstanceOf(Float32Array);
    expect(record!.embedding!.vector).toHaveLength(768);
    expect(record!.embedding!.vector[0]).toBeCloseTo(1, 6);
    expect(record!.embedding!.vector[1]).toBeCloseTo(0.123456, 5);
    expect(record!.embedding!.vector[767]).toBeCloseTo(0.5, 6);
    expect(record!.embedding!.modelVersion).toBe("ledger-read-m1");

    // The shape pin: exactly the seventeen feed fields plus the four row-only extras.
    expect(Object.keys(record!).sort()).toEqual(RECORD_KEYS);
  });

  it("a verdict without an embedding carries no vector and null provenance — and the shape stays twenty-one keys", async () => {
    await seed(pool, { leg: "orchestrator", agent: "ledger-read/by-id-plain" });

    const record = await getVerdict({ pool }, await idByAgent(pool, "ledger-read/by-id-plain"));
    expect(record).toBeDefined();
    expect(record!.embedding).toBeUndefined(); // no vector was stored, so no vector is returned
    expect(record!.embedModel).toBeNull(); // no vector, no encoder to name
    expect(record!.lang).toBeNull();
    expect(record!.messageId).toBeNull();
    expect(record!.sessionId).toBeNull(); // no session on the write, no session on the read
    expect(record!.originalAction).toBeNull();

    // The key set never grows or shrinks with a row's contents.
    expect(Object.keys(record!).sort()).toEqual(RECORD_KEYS);
  });

  it("the v2 pair rides the feed AND the record — and a row without one reads null on every field", async () => {
    // The twin leg's telemetry, exactly as a judge-pair verdict bands it: a raw probability
    // and its band, beside the v1 decisions pair for a later calibration fit to compare.
    await seed(pool, {
      modality: "image",
      confidence: 0.31,
      bands: { decisionsP: 0.7, decisionsBand: "redirect", v2P: 0.42, v2Band: "abstain" },
      agent: "ledger-read/v2-pair",
    });
    await pause(5);
    await seed(pool, { agent: "ledger-read/v2-absent" }); // no v2 twin ran on this verdict

    const rows = await recentVerdicts({ pool });
    const pair = rows.find((row) => row.agent === "ledger-read/v2-pair")!;
    expect(pair.modality).toBe("image");
    expect(pair.confidence).toBeCloseTo(0.31, 5);
    expect(pair.decisionsBand).toBe("redirect");
    expect(pair.v2P).toBeCloseTo(0.42, 5); // float4 column — never compared exactly
    expect(pair.v2Band).toBe("abstain");

    const absent = rows.find((row) => row.agent === "ledger-read/v2-absent")!;
    expect(absent.modality).toBe("text");
    expect(absent.confidence).toBeCloseTo(0.77, 5);
    expect(absent.decisionsBand).toBeNull();
    expect(absent.v2P).toBeNull();
    expect(absent.v2Band).toBeNull();

    const record = await getVerdict({ pool }, await idByAgent(pool, "ledger-read/v2-pair"));
    expect(record).toBeDefined();
    expect(record!.modality).toBe("image");
    expect(record!.confidence).toBeCloseTo(0.31, 5);
    expect(record!.decisionsBand).toBe("redirect");
    expect(record!.v2P).toBeCloseTo(0.42, 5);
    expect(record!.v2Band).toBe("abstain");
  });

  // The calibration read: the pair projection only, the effective action included — the fit
  // labels shadow rows by what they meant, never by what shadow wrote.
  it("judgePairRows projects exactly the pair columns and reports the effective action", async () => {
    await seed(pool, {
      leg: "decisions",
      confidence: 0.9,
      bands: { decisionsP: 0.98, decisionsBand: "redirect", v2P: 0.1 },
      signals: { originalAction: "redirect" }, // shadow wrote the literal `allow`
      agent: "pair/shadow-decisions",
    });
    await seed(pool, { leg: "decisions", bands: { decisionsBand: "abstain", v2P: 0.5 }, agent: "pair/carveout" });
    await seed(pool, { action: "block", leg: "drift", bands: { v2P: 0.95 }, agent: "pair/block" });
    await seed(pool, {
      modality: "image",
      leg: "decisions",
      bands: { decisionsBand: "allow", v2P: 0.2 },
      agent: "pair/image",
    });
    await seed(pool, { agent: "pair/no-twin" });

    const rows = await judgePairRows({ pool });

    // No leg filter, no v2 filter: the reader is faithful, exclusions are the labeler's job.
    expect(rows).toHaveLength(5);
    expect(rows[0]!.agent).toBe("pair/no-twin"); // newest first — ts DESC with id DESC behind it

    const shadow = rows.find((row) => row.agent === "pair/shadow-decisions")!;
    expect(shadow.action).toBe("redirect"); // COALESCE — the literal column said allow
    expect(shadow.decisionsBand).toBe("redirect");
    expect(shadow.v2P).toBeCloseTo(0.1, 5); // float4 column — never compared exactly
    expect(shadow.confidence).toBeCloseTo(0.9, 5);
    expect(shadow.modality).toBe("text");
    expect(shadow.leg).toBe("decisions");
    expect(shadow.flagged).toBe(false);
    expect(shadow.ts).toBeInstanceOf(Date);

    // The projection pin: nine fields and no more — no identityKey, sessionId, or reason,
    // because the fit needs none of them and the ledger has nowhere for a user's words.
    const pairKeys = [
      "action", "agent", "confidence", "decisionsBand", "flagged", "leg", "modality", "ts", "v2P",
    ].sort();
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(pairKeys);
    }
  });

  it("judgePairRows is unbounded by default, and honors an explicit limit and a sinceTs floor", async () => {
    for (let i = 0; i < 12; i += 1) {
      await seed(pool, { agent: `pair/limit-${String(i).padStart(2, "0")}` });
      await pause(3); // distinct ts values, so "the last N written" is well-defined
    }

    // No default cap: a fit that asked for the ledger must not silently read its newest ten.
    expect(await judgePairRows({ pool })).toHaveLength(12);
    expect((await judgePairRows({ pool }, { limit: 3 })).map((row) => row.agent)).toEqual([
      "pair/limit-11",
      "pair/limit-10",
      "pair/limit-09",
    ]);
    expect(await judgePairRows({ pool }, { limit: 0 })).toEqual([]);

    await pause(10);
    const cutoff = new Date();
    await pause(10);
    await seed(pool, { bands: { v2P: 0.3 }, agent: "pair/since-a" });
    await pause(3);
    await seed(pool, { bands: { v2P: 0.6 }, agent: "pair/since-b" });

    const since = await judgePairRows({ pool }, { sinceTs: cutoff });
    expect(since.map((row) => row.agent)).toEqual(["pair/since-b", "pair/since-a"]);
    expect(since[0]!.v2P).toBeCloseTo(0.6, 5);
  });

  it("judgePairRows breaks a same-instant tie by id DESC — the feed's tiebreak rides the projection too", async () => {
    await seed(pool, { bands: { v2P: 0.1 }, agent: "pair/tie-lower-id" });
    await pause(5);
    await seed(pool, { bands: { v2P: 0.2 }, agent: "pair/tie-higher-id" });

    // The sink cannot mint a tie (one transaction per row), so both rows are pinned to a single
    // instant — with the clock out of the picture, only the `id DESC` tiebreak can order them.
    await pool.query(`UPDATE "asguard".asguard_verdicts SET ts = now() WHERE agent LIKE 'pair/tie-%'`);

    const rows = await judgePairRows({ pool });
    expect(rows.map((row) => row.agent)).toEqual(["pair/tie-higher-id", "pair/tie-lower-id"]);
  });

  it("judgePairRows honors a custom schema — ITS verdict rows, and the default ledger stays out", async () => {
    await seed(
      pool,
      { leg: "decisions", bands: { decisionsBand: "allow", v2P: 0.4 }, agent: "pair/custom" },
      CUSTOM_SCHEMA,
    );

    const rows = await judgePairRows({ pool }, { schema: CUSTOM_SCHEMA });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.agent).toBe("pair/custom");
    expect(rows[0]!.action).toBe("allow");
    expect(await judgePairRows({ pool })).toEqual([]);
  });

  it("an id that names no row reads undefined — the contract for 'no such verdict'", async () => {
    await seed(pool, { agent: "ledger-read/by-id-one" });

    const known = await idByAgent(pool, "ledger-read/by-id-one");
    expect(await getVerdict({ pool }, known)).toBeDefined();
    expect(await getVerdict({ pool }, known + 10_000)).toBeUndefined();
    expect(await getVerdict({ pool }, 0)).toBeUndefined(); // identity ids start at 1; 0 is simply no row
  });

  it("a NULL embed_model beside a non-NULL vector — the pre-plan-9 row — keeps its embedding but carries no stamp", async () => {
    // The sink's fail-safe reaches the column state the additive ALTER leaves: a version-less
    // input stamps NULL — the column state of a pre-plan-9 row, indistinguishable to the read.
    await createPgVerdictSink(pool).write(
      minimalVerdict({
        embedding: { vector: verdictVector(), modelVersion: undefined as unknown as string },
        agent: "ledger-read/by-id-unstamped",
      }),
    );

    const record = await getVerdict({ pool }, await idByAgent(pool, "ledger-read/by-id-unstamped"));

    // DOCUMENTED CHOICE: `embedding` is present iff the vector is non-NULL (the suspect
    // search still runs on it), but `modelVersion` is absent — inventing an encoder would
    // forge provenance. `embedModel` stays null, and THAT is what the promote gate reads.
    expect(record).toBeDefined();
    expect(record!.embedModel).toBeNull();
    expect(record!.embedding).toBeDefined();
    expect(record!.embedding!.modelVersion).toBeUndefined();
    expect(record!.embedding!.vector[0]).toBeCloseTo(1, 6);
    expect(record!.embedding!.vector[767]).toBeCloseTo(0.5, 6);
  });

  it("corpusModelVersions reads the anchors' DISTINCT stamps — deduped, and empty when the corpus is", async () => {
    // An empty corpus is the gate's safe half — reuse needs no match — and reads [].
    expect(await corpusModelVersions({ pool })).toEqual([]);

    await seedAnchor(pool, { id: "ledger-read/anchor/a1", modelVersion: "ledger-read-cm/m2" });
    await seedAnchor(pool, { id: "ledger-read/anchor/a2", modelVersion: "ledger-read-cm/m1" });
    await seedAnchor(pool, { id: "ledger-read/anchor/a3", modelVersion: "ledger-read-cm/m2" });

    const versions = await corpusModelVersions({ pool });
    // Three rows, two stamps — deduped by the statement. Compared SORTED: the read promises
    // no order (no ORDER BY — promising one would be promising pg's whim).
    expect([...versions].sort()).toEqual(["ledger-read-cm/m1", "ledger-read-cm/m2"]);
  });

  it("a custom schema reads ITS tables — the default schema's ledger stays out of the answer", async () => {
    await seed(pool, { agent: "ledger-read/custom-1" }, CUSTOM_SCHEMA);
    await seed(pool, { agent: "ledger-read/custom-2", leg: "decisions" }, CUSTOM_SCHEMA);

    const summary = await ledgerStats({ pool }, { schema: CUSTOM_SCHEMA });
    expect(summary).toMatchObject({
      total: 2,
      allowed: 2,
      deflected: 0,
      ambiguous: 0,
      failedOpen: 0,
      byLeg: { "embed-text": 1, decisions: 1 },
    });
    expect((await recentVerdicts({ pool }, { schema: CUSTOM_SCHEMA })).map((r) => r.agent)).toEqual([
      "ledger-read/custom-2",
      "ledger-read/custom-1",
    ]);

    // The default ledger is empty here: the numbers came from the custom schema.
    expect((await ledgerStats({ pool })).total).toBe(0);
  });

  it("the two record-level reads honor a custom schema too — ITS verdict row, ITS anchors, nothing from the default", async () => {
    await seed(
      pool,
      {
        embedding: { vector: verdictVector(), modelVersion: "ledger-read-cm/custom" },
        lang: "fr",
        agent: "ledger-read/custom-verdict",
      },
      CUSTOM_SCHEMA,
    );
    await seedAnchor(
      pool,
      { id: "ledger-read/anchor/custom", modelVersion: "ledger-read-cm/custom" },
      CUSTOM_SCHEMA,
    );

    const record = await getVerdict(
      { pool },
      await idByAgent(pool, "ledger-read/custom-verdict", CUSTOM_SCHEMA),
      { schema: CUSTOM_SCHEMA },
    );
    expect(record).toBeDefined();
    expect(record!.embedModel).toBe("ledger-read-cm/custom");
    expect(record!.lang).toBe("fr");
    expect(record!.embedding!.modelVersion).toBe("ledger-read-cm/custom");

    expect(await corpusModelVersions({ pool }, { schema: CUSTOM_SCHEMA })).toEqual([
      "ledger-read-cm/custom",
    ]);
    // The default tables are empty here: both answers came from the custom schema.
    expect(await corpusModelVersions({ pool })).toEqual([]);
  });

  it("the connectionString inlet resolves its own pool — same ledger, one call, no leak", async () => {
    await seed(pool, { agent: "ledger-read/inlet" });

    // The dual inlet is the factory's contract: a caller with only a URL never builds a Pool.
    expect(await ledgerStats({ connectionString: PG_URL as string })).toMatchObject({
      total: 1,
      allowed: 1,
      deflected: 0,
      ambiguous: 0,
      failedOpen: 0,
      byLeg: { "embed-text": 1 },
    });
    expect(await recentVerdicts({ connectionString: PG_URL as string })).toHaveLength(1);
    // All four reads take the same inlet — the record-level pair included.
    const record = await getVerdict(
      { connectionString: PG_URL as string },
      await idByAgent(pool, "ledger-read/inlet"),
    );
    expect(record).toBeDefined();
    expect(record!.agent).toBe("ledger-read/inlet");
    expect(await corpusModelVersions({ connectionString: PG_URL as string })).toEqual([]);
  });

  it("a pool that cannot answer rejects PG_UNREACHABLE with the original error as cause", async () => {
    // Nothing listens here: all four reads fail at connect time.
    const dead = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres",
      connectionTimeoutMillis: 1000,
    });
    try {
      for (const read of [
        () => ledgerStats({ pool: dead }),
        () => recentVerdicts({ pool: dead }),
        () => getVerdict({ pool: dead }, 1),
        () => corpusModelVersions({ pool: dead }),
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
 * The caller-config guards, un-gated: they must refuse before the pool is touched, as a
 * plain `Error` — the five-code taxonomy describes transport failures, and these never
 * reached Postgres. The poisoned pool fails the case if a guard grows a connection attempt.
 */
describe("ledger read argument validation", () => {
  it("a non-identifier schema throws before any pool access — on all four reads", async () => {
    const { deps, attempts } = poisonedPool();
    for (const schema of ['asguard"; DROP SCHEMA', "asguard ledger"]) {
      for (const read of [
        () => ledgerStats(deps, { schema }),
        () => recentVerdicts(deps, { schema }),
        () => getVerdict(deps, 1, { schema }),
        () => corpusModelVersions(deps, { schema }),
      ]) {
        const failure = await read().then(() => null).catch((err: unknown) => err);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(AsguardPgError);
        // the schema guard's own message — the read surface reuses it, never forks it
        expect((failure as Error).message).toContain("schema must match");
      }
    }
    expect(attempts()).toBe(0); // eight refusals, zero round trips
  });

  it("a non-integer verdict id throws before any pool access — NaN would die inside pg, mislabeled", async () => {
    const { deps, attempts } = poisonedPool();
    for (const id of [Number.NaN, Infinity, 1.5]) {
      const failure = await getVerdict(deps, id)
        .then(() => null)
        .catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(AsguardPgError);
      expect((failure as Error).message).toContain("id must be an integer");
      expect((failure as Error).message).toContain(String(id));
    }
    expect(attempts()).toBe(0); // three refusals, zero round trips
  });

  it("a negative verdict id is NOT a guard refusal — it names no row and reads undefined", async () => {
    // The guard is on the value's TYPE, not on whether a row exists (same ruling as limit 0):
    // -1 rides to pg — one round trip is the proof it was not refused.
    const { deps, attempts } = poisonedPool();
    await getVerdict(deps, -1).catch(() => "the poisoned pool rejects the query");
    expect(attempts()).toBe(1);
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
    // The guard admits 0 — an empty feed is a coherent answer; this case is about admission.
    await recentVerdicts(deps, { limit: 0 }).catch(() => "the poisoned pool rejects the query");
    expect(attempts()).toBe(1);
  });

  it("judgePairRows refuses a non-identifier schema and a non-integer limit before any pool access", async () => {
    const { deps, attempts } = poisonedPool();
    for (const schema of ['asguard"; DROP SCHEMA', "asguard ledger"]) {
      const failure = await judgePairRows(deps, { schema })
        .then(() => null)
        .catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(AsguardPgError);
      // the schema guard's own message — the read surface reuses it, never forks it
      expect((failure as Error).message).toContain("schema must match");
    }
    for (const limit of [-1, 1.5]) {
      const failure = await judgePairRows(deps, { limit })
        .then(() => null)
        .catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(AsguardPgError);
      expect((failure as Error).message).toContain("limit");
      expect((failure as Error).message).toContain(String(limit));
    }
    expect(attempts()).toBe(0); // four refusals, zero round trips
  });

  it("judgePairRows surfaces PG_UNREACHABLE with the original error as cause", async () => {
    const dead = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres",
      connectionTimeoutMillis: 1000,
    });
    try {
      const failure = await judgePairRows({ pool: dead })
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

// describePg, not a bare describe: without ASGUARD_PG_TEST_URL this must SKIP with the rest of
// the file rather than try to reach a database that was never promised
describePg("ledger read surface — the band distribution per modality", () => {
  it("counts embed_band and failed_open per modality, so caption drift is answerable", async () => {
    const pool = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    try {
      await pool.query(`TRUNCATE "asguard".asguard_verdicts`);
      // a text turn that banded pass, a file turn that banded block, and one that failed open.
      // The band rides in `bands`, which is where the sink reads it from.
      await seed(pool, { modality: "text", bands: { embedBand: "pass" } });
      await seed(pool, { modality: "image", bands: { embedBand: "block" } });
      await seed(pool, { leg: "decisions", modality: "image", failedOpen: true });

      const summary = await ledgerStats({ pool });

      expect(summary.byModality.text).toEqual({ total: 1, embedPass: 1, embedAmbiguous: 0, embedBlock: 0, failedOpen: 0 });
      expect(summary.byModality.image).toEqual({ total: 2, embedPass: 0, embedAmbiguous: 0, embedBlock: 1, failedOpen: 1 });
    } finally {
      await pool.end();
    }
  });
});


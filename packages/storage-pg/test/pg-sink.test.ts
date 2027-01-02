// The pg arm of the store contract for the verdict sink: a full-pg bundle, no memory reference.
// The pool belongs to THIS file, not `make` — the suite never closes a bundle, so the arm
// tears it down in afterAll. The sink only appends: cases TRUNCATE per beforeEach.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import type { StoresBundle } from "@asguardjs/asguard-core";
import { createPgStores } from "../src/create-pg-stores";
import { createPgDriftStore } from "../src/pg-drift-store";
import { createPgAnchorStore } from "../src/pg-anchor-store";
import { createPgFailModeStore } from "../src/pg-fail-mode-store";
import { createPgModeStore } from "../src/pg-mode-store";
import { createPgThresholdStore } from "../src/pg-threshold-store";
import { createPgVerdictSink, type PgSinkInput } from "../src/pg-verdict-sink";
import { AsguardPgError } from "../src/error";
import { provisionStores } from "../src/schema";
import { fromPgVector } from "../src/serialize";
import { defineStoreContract } from "./contract-suite";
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
    agent: "pg-sink/agent",
    identityKey: "pg-sink/identity",
    ...overrides,
  };
}

/**
 * 768 dims (the column's pin) and unit length — `v[0] = 1` is exactly representable in
 * float32, so the stored value survives the column bit-exactly.
 */
function unitVector768(): Float32Array {
  const vector = new Float32Array(768);
  vector[0] = 1;
  return vector;
}

/** The verdicts ledger's exact columns, as the frozen DDL creates them — the privacy pin. */
const DDL_COLUMNS = [
  "id", "ts", "agent", "identity_key", "modality", "action", "leg", "flagged", "confidence",
  "sim_in", "sim_out", "embed_band", "decisions_p", "decisions_band", "latency_ms", "reason",
  "original_action", "embedding", "message_id", "lang", "session_id", "embed_model", "created_at",
  "v2_p", "v2_band",
  "failed_open",
];

/** The single row the case just wrote, by its agent key — the ledger's only read path here. */
async function rowByAgent(pool: Pool, agent: string): Promise<Record<string, unknown> | undefined> {
  const result = await pool.query<Record<string, unknown>>(
    "SELECT * FROM \"asguard\".asguard_verdicts WHERE agent = $1",
    [agent],
  );
  return result.rows[0];
}

type ErrorCall = [message: string, meta: Record<string, unknown> | undefined];

function fakeLogger(): { calls: ErrorCall[]; logger: { error(m: string, meta?: Record<string, unknown>): void } } {
  const calls: ErrorCall[] = [];
  return { calls, logger: { error: (message, meta) => void calls.push([message, meta]) } };
}

describePg("pg verdict sink", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    const status = await provisionStores(pool);
    if (!status.ok) throw new Error(`provisioning failed: ${status.error}`);
  });

  afterAll(async () => {
    await pool.end();
  });

  // Applies to every case: an empty ledger is all the isolation a sink needs.
  beforeEach(async () => {
    await pool.query("TRUNCATE \"asguard\".asguard_verdicts");
  });

  /**
   * A FRESH full-pg bundle per call: TRUNCATEs all five pg tables — which also keeps "first
   * id-less mint is anchor-1" true for the collision block.
   */
  const make = async (): Promise<StoresBundle> => {
    await pool.query(
      "TRUNCATE \"asguard\".asguard_anchors, \"asguard\".asguard_agent_modes, \"asguard\".asguard_drift, " +
        '"asguard".asguard_fail_modes, "asguard".asguard_thresholds, "asguard".asguard_verdicts',
    );
    return {
      anchorStore: createPgAnchorStore(pool),
      modeStore: createPgModeStore(pool),
      driftStore: createPgDriftStore(pool),
      thresholdStore: createPgThresholdStore(pool),
      failModeStore: createPgFailModeStore(pool),
      verdictSink: createPgVerdictSink(pool),
    };
  };

  defineStoreContract("pg verdicts (full pg bundle)", () => make());

  // PG-specific behavior the port contract cannot see: which columns the write fills, what
  // it refuses to carry, and what the factory wires. Keys stay under pg-sink/*.

  it("a minimal verdict lands exactly one row — band fields, reason, original_action, embedding, message_id, lang, session_id all null", async () => {
    await expect(createPgVerdictSink(pool).write(minimalVerdict())).resolves.toBeUndefined();

    const row = await rowByAgent(pool, "pg-sink/agent");
    expect(row).toBeDefined();
    expect(row?.confidence).toBeCloseTo(0.77, 5);
    expect(row?.sim_in).toBeNull();
    expect(row?.sim_out).toBeNull();
    expect(row?.embed_band).toBeNull();
    expect(row?.decisions_p).toBeNull();
    expect(row?.decisions_band).toBeNull();
    expect(row?.reason).toBeNull();
    expect(row?.original_action).toBeNull();
    expect(row?.embedding).toBeNull();
    expect(row?.message_id).toBeNull();
    expect(row?.lang).toBeNull();
    expect(row?.session_id).toBeNull();
    expect(row?.embed_model).toBeNull();
    expect(row?.v2_p).toBeNull();
    expect(row?.v2_band).toBeNull();

    const count = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM \"asguard\".asguard_verdicts",
    );
    expect(count.rows[0]?.n).toBe(1); // one verdict, one row — never an append-per-field
  });

  it("a full verdict stores every band field, the reason, and the signal-derived original_action", async () => {
    await createPgVerdictSink(pool).write(
      minimalVerdict({
        action: "redirect",
        confidence: 0.4,
        leg: "orchestrator",
        flagged: true,
        reason: "OFF_TOPIC",
        bands: {
          simIn: 0.91,
          simOut: 0.12,
          embedBand: "pass",
          decisionsP: 0.98,
          decisionsBand: "allow",
        },
        signals: { originalAction: "redirect" },
        agent: "pg-sink/full",
      }),
    );

    const row = await rowByAgent(pool, "pg-sink/full");
    expect(row?.sim_in).toBeCloseTo(0.91, 5);
    expect(row?.sim_out).toBeCloseTo(0.12, 5);
    expect(row?.embed_band).toBe("pass");
    expect(row?.decisions_p).toBeCloseTo(0.98, 5);
    expect(row?.decisions_band).toBe("allow");
    expect(row?.reason).toBe("OFF_TOPIC");
    expect(row?.original_action).toBe("redirect");
  });

  it("the judge-pair twin's pair lands in v2_p/v2_band — bands without them store NULL", async () => {
    const sink = createPgVerdictSink(pool);
    // The twin leg bands a raw probability and returns no verdict, so the pair is all the row
    // carries of it — telemetry a later calibration fit reads.
    await sink.write(minimalVerdict({ bands: { v2P: 0.42, v2Band: "abstain" }, agent: "pg-sink/v2-pair" }));
    // v1 fields only: no v2 twin ran, so both columns read NULL — a row with holes.
    await sink.write(
      minimalVerdict({ bands: { simIn: 0.9, embedBand: "pass" }, agent: "pg-sink/v2-absent" }),
    );

    const pair = await rowByAgent(pool, "pg-sink/v2-pair");
    expect(pair?.v2_p).toBeCloseTo(0.42, 5); // float4 column — never compared exactly
    expect(pair?.v2_band).toBe("abstain");
    expect((await rowByAgent(pool, "pg-sink/v2-absent"))?.v2_p).toBeNull();
    expect((await rowByAgent(pool, "pg-sink/v2-absent"))?.v2_band).toBeNull();
  });

  it("the pair rides BOTH statement shapes — plain and with-embedding — without displacing the vector", async () => {
    const sink = createPgVerdictSink(pool);
    // Plain shape: v2_band joins the VERDICT_COLUMNS tail.
    await sink.write(minimalVerdict({ bands: { v2P: 0.42, v2Band: "redirect" }, agent: "pg-sink/v2-plain" }));
    // With-embedding shape: the pair joins the tail too, so the stamp and the `::vector`
    // parameter keep their own slots — a misbound value here dies in the cast.
    await sink.write(
      minimalVerdict({
        bands: { v2P: 0.42, v2Band: "redirect" },
        embedding: { vector: unitVector768(), modelVersion: "pg-sink-v2-m1" },
        agent: "pg-sink/v2-embedded",
      }),
    );

    for (const agent of ["pg-sink/v2-plain", "pg-sink/v2-embedded"]) {
      const row = await rowByAgent(pool, agent);
      expect(row?.v2_p).toBeCloseTo(0.42, 5);
      expect(row?.v2_band).toBe("redirect");
    }
    const embedded = await rowByAgent(pool, "pg-sink/v2-embedded");
    expect(embedded?.embed_model).toBe("pg-sink-v2-m1"); // the stamp kept its slot
    expect(embedded?.embedding).not.toBeNull(); // and so did the vector
  });

  it("original_action comes only from a STRING signals.originalAction — non-string or absent stays null", async () => {
    const sink = createPgVerdictSink(pool);
    await sink.write(
      minimalVerdict({ signals: { originalAction: 42 }, agent: "pg-sink/signal-nonstring" }),
    );
    await sink.write(minimalVerdict({ agent: "pg-sink/signal-absent" }));

    expect((await rowByAgent(pool, "pg-sink/signal-nonstring"))?.original_action).toBeNull();
    expect((await rowByAgent(pool, "pg-sink/signal-absent"))?.original_action).toBeNull();
  });

  it("an extended verdict stores the derived embedding, message_id, and lang — the vector parses back", async () => {
    await createPgVerdictSink(pool).write(
      minimalVerdict({
        embedding: { vector: unitVector768(), modelVersion: "pg-sink-m1" },
        messageId: "m-1",
        lang: "en",
        agent: "pg-sink/embedded",
      }),
    );

    const row = await rowByAgent(pool, "pg-sink/embedded");
    expect(row?.message_id).toBe("m-1");
    expect(row?.lang).toBe("en");

    // `embedding::text` is the pgvector literal — brackets, commas, no spaces.
    const literal = await pool.query<{ embedding: string }>(
      "SELECT embedding::text AS embedding FROM \"asguard\".asguard_verdicts WHERE agent = $1",
      ["pg-sink/embedded"],
    );
    const text = literal.rows[0]?.embedding ?? "";
    expect(text.startsWith("[")).toBe(true);
    expect(text.endsWith("]")).toBe(true);
    const parsed = fromPgVector(text);
    expect(parsed).toBeInstanceOf(Float32Array);
    expect(parsed).toHaveLength(768);
    expect(parsed[0]).toBeCloseTo(1, 6);
  });

  it("embed_model carries the embedding's modelVersion on an embedded write and NULL without one", async () => {
    const sink = createPgVerdictSink(pool);
    // The with-embedding shape is the ONLY one that stamps.
    await sink.write(
      minimalVerdict({
        embedding: { vector: unitVector768(), modelVersion: "pg-sink-m9" },
        agent: "pg-sink/embed-model",
      }),
    );
    await sink.write(minimalVerdict({ agent: "pg-sink/no-embed-model" }));

    expect((await rowByAgent(pool, "pg-sink/embed-model"))?.embed_model).toBe("pg-sink-m9");
    expect((await rowByAgent(pool, "pg-sink/no-embed-model"))?.embed_model).toBeNull();
  });

  it("a verdict's sessionId lands in session_id in BOTH statement shapes — plain and with-embedding", async () => {
    const sink = createPgVerdictSink(pool);
    // The plain shape: session_id rides the VERDICT_COLUMNS tail, right after lang.
    await sink.write(minimalVerdict({ sessionId: "s-abc", agent: "pg-sink/session-plain" }));
    // The with-embedding shape: session_id keeps its slot ahead of the stamp and the vector.
    await sink.write(
      minimalVerdict({
        sessionId: "s-abc",
        embedding: { vector: unitVector768(), modelVersion: "pg-sink-session-m1" },
        agent: "pg-sink/session-embedded",
      }),
    );

    expect((await rowByAgent(pool, "pg-sink/session-plain"))?.session_id).toBe("s-abc");
    expect((await rowByAgent(pool, "pg-sink/session-embedded"))?.session_id).toBe("s-abc");
  });

  it("a verdict without sessionId stores NULL in both shapes — a sessionless write has no phantom session", async () => {
    const sink = createPgVerdictSink(pool);
    await sink.write(minimalVerdict({ agent: "pg-sink/session-absent" }));
    await sink.write(
      minimalVerdict({
        embedding: { vector: unitVector768(), modelVersion: "pg-sink-session-m2" },
        agent: "pg-sink/session-absent-embedded",
      }),
    );

    expect((await rowByAgent(pool, "pg-sink/session-absent"))?.session_id).toBeNull();
    expect((await rowByAgent(pool, "pg-sink/session-absent-embedded"))?.session_id).toBeNull();
  });

  it("the ledger carries no raw-text column — the column list is exactly the frozen DDL's", async () => {
    const result = await pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2",
      ["asguard", "asguard_verdicts"],
    );
    const columns = result.rows.map((row) => row.column_name).sort();

    // The exact DDL list (CREATE TABLE plus the additive ALTERs: embed_model, session_id, the
    // v2 pair, then failed_open), no more, no less: a new column means the schema moved and
    // this pin must be re-cut.
    expect(columns).toEqual([...DDL_COLUMNS].sort());

    for (const forbidden of ["content", "text", "utterance", "message"]) {
      expect(columns).not.toContain(forbidden);
    }
  });

  it("a fractional latencyMs rounds into the integer latency_ms column", async () => {
    await createPgVerdictSink(pool).write(
      minimalVerdict({ latencyMs: 123.7, agent: "pg-sink/latency" }),
    );
    expect((await rowByAgent(pool, "pg-sink/latency"))?.latency_ms).toBe(124);
  });

  it("telemetry: false → the factory's sink writes nothing and logs nothing per write", async () => {
    const { calls, logger } = fakeLogger();
    const stores = await createPgStores({ pool }, { telemetry: false, logger });
    try {
      // The opt-out's ONE boot line — a chosen silence must be visible — before any write.
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toContain("telemetry disabled");
      const bootLines = calls.length;

      await expect(stores.verdictSink.write(minimalVerdict())).resolves.toBeUndefined();

      // The ledger this write would have fed is absent — or, on a shared database, empty.
      // Either way the write landed nowhere.
      const reg = await pool.query<{ reg: string | null }>(
        "SELECT to_regclass('asguard.asguard_verdicts') AS reg",
      );
      if (reg.rows[0]?.reg !== null) {
        const count = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM \"asguard\".asguard_verdicts",
        );
        expect(count.rows[0]?.n).toBe(0);
      }

      // The quiet half: the boot line above is still the only thing the logger ever saw.
      expect(calls).toHaveLength(bootLines);
    } finally {
      await stores.close(); // injected pool — stays open for the other cases
    }
  });

  it("telemetry on (the default) → the factory's sink is the pg writer — a write lands a row", async () => {
    const stores = await createPgStores({ pool });
    try {
      await stores.verdictSink.write(minimalVerdict({ agent: "pg-sink/factory-wired" }));
      expect(await rowByAgent(pool, "pg-sink/factory-wired")).toBeDefined();
    } finally {
      await stores.close();
    }
  });

  it("a pool that cannot answer rejects PG_UNREACHABLE with the original error as cause", async () => {
    // Nothing listens here: the write fails at connect time.
    const dead = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres",
      connectionTimeoutMillis: 1000,
    });
    try {
      const failure = await createPgVerdictSink(dead)
        .write(minimalVerdict())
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
describePg("pg verdict sink — a fail-open is a column, not a log line", () => {
  it("a marked verdict lands failed_open = true, and the ledger can count it", async () => {
    const pool = new Pool({ connectionString: PG_URL as string, statement_timeout: 5000 });
    try {
      const sink = createPgVerdictSink(pool);
      await pool.query(`TRUNCATE "asguard".asguard_verdicts`);
      await sink.write(minimalVerdict({ failedOpen: true }));
      await sink.write(minimalVerdict({}));
      const row = await pool.query(
        `SELECT count(*) FILTER (WHERE failed_open)::int AS marked, count(*) FILTER (WHERE failed_open IS NULL)::int AS unmarked FROM "asguard".asguard_verdicts`,
      );
      expect(row.rows[0]).toEqual({ marked: 1, unmarked: 1 });
    } finally {
      await pool.end();
    }
  });
});

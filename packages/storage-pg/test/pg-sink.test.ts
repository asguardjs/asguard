// The pg arm of the store contract for the verdict sink — the last interim reference to go
// real. The bundle handed to the plain contract composes the FULL pg state for the first
// time: pg anchors (Task 7), pg modes + drift (Task 6), and the pg sink (this task) — no
// memory reference anywhere, which is what makes the suite's "write resolves" case a
// statement about the real pg writer rather than about a quiet stand-in.
//
// The pool belongs to THIS file, not to `make`: the contract suite never closes a bundle
// (`StoresBundle` has no close), so the arm that owns the pool tears it down in afterAll —
// the exact discipline the suite header asks of an arm.
//
// Isolation: the sink only ever appends, so every pg-specific case TRUNCATEs
// asguard_verdicts (via beforeEach) and reads back by its own agent key, which is what keeps
// these cases order-independent; `make` TRUNCATEs all four pg tables for the contract block.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import type { StoresBundle } from "@triptip-org/asguard-core";
import { createPgStores } from "../src/create-pg-stores";
import { createPgDriftStore } from "../src/pg-drift-store";
import { createPgAnchorStore } from "../src/pg-anchor-store";
import { createPgModeStore } from "../src/pg-mode-store";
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
 * The extended-input embedding fixture: 768 dims (the `vector(768)` column's pin) and unit
 * length — `v[0] = 1` with zeros elsewhere is norm exactly 1, and 1 is exactly representable
 * in float32, so the stored value survives the column bit-exactly.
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
  "original_action", "embedding", "message_id", "lang", "embed_model", "created_at",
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

  // Applies to every case in this file, contract cases included: an empty ledger to write
  // into is all the isolation a sink needs, and a TRUNCATE is harmless to a case that does
  // not read the table back.
  beforeEach(async () => {
    await pool.query("TRUNCATE \"asguard\".asguard_verdicts");
  });

  /**
   * A FRESH full-pg bundle per call: the contract cases assume empty state, so `make`
   * TRUNCATEs all four pg tables before returning — which also keeps "first id-less mint is
   * anchor-1" true for the collision block.
   */
  const make = async (): Promise<StoresBundle> => {
    await pool.query(
      "TRUNCATE \"asguard\".asguard_anchors, \"asguard\".asguard_agent_modes, \"asguard\".asguard_drift, \"asguard\".asguard_verdicts",
    );
    return {
      anchorStore: createPgAnchorStore(pool),
      modeStore: createPgModeStore(pool),
      driftStore: createPgDriftStore(pool),
      verdictSink: createPgVerdictSink(pool),
    };
  };

  defineStoreContract("pg verdicts (full pg bundle)", () => make());

  // ---------------------------------------------------------------------------
  // PG-specific behavior the port contract cannot see: which columns the write fills, what
  // it refuses to carry, and what the factory wires. Keys stay under pg-sink/* so nothing
  // here reads another case's rows and nothing depends on vitest's execution order.
  // ---------------------------------------------------------------------------

  it("a minimal verdict lands exactly one row — band fields, reason, original_action, embedding, message_id, lang all null", async () => {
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
    expect(row?.embed_model).toBeNull();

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

    // `embedding::text` is the pgvector literal the column hands back — brackets, commas, no
    // spaces — and it parses into the vector the case sent in.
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
    // The with-embedding shape is the ONLY one that stamps: the vector arrives with the name
    // of the encoder that produced it, so the row can say so.
    await sink.write(
      minimalVerdict({
        embedding: { vector: unitVector768(), modelVersion: "pg-sink-m9" },
        agent: "pg-sink/embed-model",
      }),
    );
    // The without-embedding shape has no vector, hence no provenance — NULL, never inferred.
    await sink.write(minimalVerdict({ agent: "pg-sink/no-embed-model" }));

    expect((await rowByAgent(pool, "pg-sink/embed-model"))?.embed_model).toBe("pg-sink-m9");
    expect((await rowByAgent(pool, "pg-sink/no-embed-model"))?.embed_model).toBeNull();
  });

  it("the ledger carries no raw-text column — the column list is exactly the frozen DDL's", async () => {
    // Schema-scoped: the ledger is read out of the `asguard` schema, not out of whatever
    // else in this database happens to share the table's name.
    const result = await pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2",
      ["asguard", "asguard_verdicts"],
    );
    const columns = result.rows.map((row) => row.column_name).sort();

    // The exact list schema.ts's verdicts DDL creates (the CREATE TABLE plus the additive
    // embed_model ALTER), no more and no less: a column that appears here without being in
    // that list means the schema moved and the pin must be re-cut, not that the sink quietly
    // started writing somewhere new.
    expect(columns).toEqual([...DDL_COLUMNS].sort());

    // The load-bearing half, spelled out: none of these names may ever exist on the table.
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
      // The opt-out's ONE boot line (the design's telemetry constraint: a chosen silence must
      // be visible) — and nothing else, before a single write happens.
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toContain("telemetry disabled");
      const bootLines = calls.length;

      await expect(stores.verdictSink.write(minimalVerdict())).resolves.toBeUndefined();

      // The ledger this write would have fed is absent (telemetry withheld its DDL) — or, on
      // this shared database, already provisioned by another suite and therefore empty.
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

      // And the quiet half: not one logger.error across the whole write path — the boot line
      // above is still the only thing the logger ever saw.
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
    // Nothing listens here, so the write fails at connect time — the one path where a sink
    // error is a transport failure rather than a data failure.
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

// Schema-qualified storage: asguard's six tables live under a dedicated schema ("asguard" by
// default), never in `public`. Gated cases provision into a THROWAWAY database (the "public
// has none" assertion needs a clean slate); name-guard cases run un-gated on a poisoned pool.
import { describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createPgStores } from "../src/create-pg-stores";
import {
  createSchemaDdl,
  provisionStores,
  provisionVerdicts,
  thresholdsDdl,
  VECTOR_EXTENSION_DDL,
  verdictsV2BandColumnDdl,
  verdictsV2PColumnDdl,
} from "../src/schema";
import { runRetention } from "../src/retention";
import { AsguardPgError } from "../src/error";
import { describePg, withFreshDb } from "./pg-harness";

/** The six tables asguard provisions, sorted — the complete inventory of a full provision. */
const ALL_TABLES = [
  "asguard_agent_modes",
  "asguard_anchors",
  "asguard_drift",
  "asguard_fail_modes",
  "asguard_thresholds",
  "asguard_verdicts",
];

/** The always-provisioned inventory: everything but the ledger — the bands and the fail-mode
 *  switch are not telemetry. */
const ALWAYS_TABLES = ALL_TABLES.filter((name) => name !== "asguard_verdicts");

/** Every asguard table living under `schema` — the schema-scoped inventory read. */
async function tablesUnder(pool: Pool, schema: string): Promise<string[]> {
  const result = await pool.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'asguard\\_%' ORDER BY table_name",
    [schema],
  );
  return result.rows.map((row) => row.table_name);
}

/** The verdicts regclass under `schema`, or null when the telemetry DDL never ran there. */
async function verdictsTable(pool: Pool, schema: string): Promise<string | null> {
  const res = await pool.query<{ reg: string | null }>(
    `SELECT to_regclass('${schema}.asguard_verdicts') AS reg`,
  );
  return res.rows[0].reg;
}

/** A valid anchor row for the custom-schema write path: 768 dims, unit length, `v[0] = 1`. */
function anchorRow(cluster: string) {
  const vector = new Float32Array(768);
  vector[0] = 1;
  return {
    cluster,
    utterance: `schema row — ${cluster}`,
    vector,
    corpusVersion: "schema-c1",
    modelVersion: "schema-m1",
    modality: "text" as const,
  };
}

describePg("schema-qualified storage", () => {
  it("the default schema is asguard — the six tables land there and public keeps none", async () => {
    await withFreshDb("asguard_schema_default", async (pool) => {
      const status = await provisionStores(pool);
      expect(status).toEqual({ ok: true });

      expect(await tablesUnder(pool, "asguard")).toEqual(ALL_TABLES);
      // The load-bearing half: no asguard table in public, under any name.
      expect(await tablesUnder(pool, "public")).toEqual([]);

      expect(await verdictsTable(pool, "asguard")).toBe("asguard.asguard_verdicts");
      await expect(pool.query('SELECT 1 FROM "asguard".asguard_anchors')).resolves.toBeDefined();
    });
  });

  it("a custom schema moves every table AND every store statement — the ports read and write it", async () => {
    await withFreshDb("asguard_schema_custom", async (pool) => {
      const SCHEMA = "asguard_test_custom";
      // Provisioned twice, like boot is: the CREATE SCHEMA itself must be idempotent too.
      expect(await provisionStores(pool, { schema: SCHEMA })).toEqual({ ok: true });
      expect(await provisionStores(pool, { schema: SCHEMA })).toEqual({ ok: true });

      expect(await tablesUnder(pool, SCHEMA)).toEqual(ALL_TABLES);
      expect(await tablesUnder(pool, "public")).toEqual([]);

      const stores = await createPgStores({ pool }, { schema: SCHEMA });
      try {
        await stores.anchorStore.upsert(anchorRow("schema/custom/anchors"));
        await stores.modeStore.set("schema/custom/agent", "enforce");
        await stores.driftStore.setStreak("schema/custom/identity", 2);
        await stores.thresholdStore!.set("schema/custom/agent", { llmAllow: 0.85, llmBlock: 0.3 });
        await stores.verdictSink.write({
          action: "allow",
          confidence: 0.9,
          leg: "orchestrator",
          modality: "text",
          latencyMs: 3,
          flagged: false,
          agent: "schema/custom/verdict",
          identityKey: "schema/custom/identity",
        });

        // Readable under the custom schema and nowhere else — the unqualified read must fail.
        await expect(
          pool.query("SELECT 1 FROM asguard_anchors"),
        ).rejects.toThrowError(/does not exist/);
        expect(
          (await pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM "asguard_test_custom".asguard_anchors WHERE cluster = $1',
            ["schema/custom/anchors"],
          )).rows[0]?.n,
        ).toBe(1);
        expect(
          (await pool.query<{ mode: string }>(
            'SELECT mode FROM "asguard_test_custom".asguard_agent_modes WHERE agent = $1',
            ["schema/custom/agent"],
          )).rows[0]?.mode,
        ).toBe("enforce");
        expect(
          (await pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM "asguard_test_custom".asguard_verdicts WHERE agent = $1',
            ["schema/custom/verdict"],
          )).rows[0]?.n,
        ).toBe(1);
        const bands = await pool.query<{ llm_allow: number; llm_block: number }>(
          'SELECT llm_allow, llm_block FROM "asguard_test_custom".asguard_thresholds WHERE agent = $1',
          ["schema/custom/agent"],
        );
        expect(bands.rows).toHaveLength(1);
        expect(bands.rows[0]?.llm_allow).toBeCloseTo(0.85, 5);
        expect(bands.rows[0]?.llm_block).toBeCloseTo(0.3, 5);

        // Retention deletes from the SAME schema the ledger lives in.
        await expect(stores.runRetention({ verdictsDays: 30 })).resolves.toEqual({ deleted: 0 });
        expect(await verdictsTable(pool, SCHEMA)).toBe(`${SCHEMA}.asguard_verdicts`);
      } finally {
        await stores.close(); // injected pool — the throwaway database drops it below
      }
    });
  });

  it("telemetry: false withholds the ledger under a custom schema, like it does under asguard", async () => {
    await withFreshDb("asguard_schema_notele", async (pool) => {
      const SCHEMA = "asguard_test_notele";
      const status = await provisionStores(pool, { schema: SCHEMA, telemetry: false });
      expect(status).toEqual({ ok: true });

      expect(await tablesUnder(pool, SCHEMA)).toEqual(ALWAYS_TABLES);
      expect(await verdictsTable(pool, SCHEMA)).toBeNull();
    });
  });
});

// The thresholds table (the per-agent judge bands): provisioned BESIDE modes and drift, never
// gated — a deployment that withholds the telemetry ledger still pins its bands, so the
// table's only contract is the additive idiom itself. Unlike the verdicts columns below there
// is no frozen fixture to honor: the table ships whole, so a plain fresh-boot + re-run case
// carries the idempotence proof.

/** A table's columns under `schema`, in ordinal order — the shape a fresh DDL must produce. */
async function tableColumns(
  pool: Pool,
  schema: string,
  table: string,
): Promise<Array<{ name: string; dataType: string; nullable: boolean; deflt: string | null }>> {
  const result = await pool.query<{
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    "SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns" +
      " WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
    [schema, table],
  );
  return result.rows.map((row) => ({
    name: row.column_name,
    dataType: row.data_type,
    nullable: row.is_nullable === "YES",
    deflt: row.column_default,
  }));
}

/** The indexes on `schema.table`, as `[name, isPrimary]` — the PK-only pin for thresholds. */
async function indexesOn(
  pool: Pool,
  schema: string,
  table: string,
): Promise<Array<{ name: string; isPrimary: boolean }>> {
  const result = await pool.query<{ name: string; is_primary: boolean }>(
    "SELECT ic.relname AS name, i.indisprimary AS is_primary FROM pg_index i" +
      " JOIN pg_class ic ON ic.oid = i.indexrelid" +
      " JOIN pg_class tc ON tc.oid = i.indrelid" +
      " JOIN pg_namespace n ON n.oid = tc.relnamespace" +
      " WHERE n.nspname = $1 AND tc.relname = $2 ORDER BY ic.relname",
    [schema, table],
  );
  return result.rows.map((row) => ({ name: row.name, isPrimary: row.is_primary }));
}

describePg("thresholds table", () => {
  it("a fresh boot carries the column contract — and running provision twice is a no-op", async () => {
    await withFreshDb("asguard_thresholds_fresh", async (pool) => {
      expect(await provisionStores(pool)).toEqual({ ok: true });
      expect(await provisionStores(pool)).toEqual({ ok: true }); // re-run: no error, no rewrite

      expect(await tablesUnder(pool, "asguard")).toEqual(ALL_TABLES);
      expect(await tablesUnder(pool, "public")).toEqual([]);

      expect(await tableColumns(pool, "asguard", "asguard_thresholds")).toEqual([
        { name: "agent", dataType: "text", nullable: false, deflt: null },
        { name: "llm_allow", dataType: "real", nullable: false, deflt: null },
        { name: "llm_block", dataType: "real", nullable: false, deflt: null },
        { name: "updated_at", dataType: "timestamp with time zone", nullable: false, deflt: "now()" },
      ]);
    });
  });

  it("the primary key is the table's ONLY index — one row per agent needs nothing else", async () => {
    await withFreshDb("asguard_thresholds_idx", async (pool) => {
      expect(await provisionStores(pool)).toEqual({ ok: true });

      const indexes = await indexesOn(pool, "asguard", "asguard_thresholds");
      expect(indexes).toHaveLength(1); // no secondary index to provision or name
      expect(indexes[0]?.isPrimary).toBe(true);
      expect(indexes[0]?.name).toBe("asguard_thresholds_pkey");
    });
  });
});

// The table's DDL text, un-gated: the additive idiom is the whole contract, so the statement
// is pinned verbatim — a consumer's migration runs exactly what a boot would.

describe("thresholds DDL text", () => {
  it("CREATE TABLE IF NOT EXISTS, schema-qualified — custom schemas build, they do not fork", () => {
    expect(thresholdsDdl("asguard")).toBe(`CREATE TABLE IF NOT EXISTS "asguard".asguard_thresholds (
  agent text PRIMARY KEY,
  llm_allow real NOT NULL,
  llm_block real NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (llm_allow >= 0 AND llm_allow <= 1 AND llm_block >= 0 AND llm_block <= 1 AND llm_allow > llm_block)
)`);
    expect(thresholdsDdl("asguard_custom")).toContain('"asguard_custom".asguard_thresholds');
  });
});

// The verdicts ledger's `embed_model` column: a stored vector is only reusable if the ledger
// can name its encoder (spec §5), so the column is DDL — and a pre-plan-9 table gains it by
// an additive ALTER that leaves its rows standing with NULL.

/**
 * The verdicts DDL as it shipped before `embed_model`, copied verbatim on purpose: this text
 * is the fixture, pinning the pre-plan-9 shape exactly as real deployments hold it.
 */
const PRE_PLAN9_VERDICTS_DDL = `CREATE TABLE IF NOT EXISTS "asguard".asguard_verdicts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  agent text NOT NULL,
  identity_key text NOT NULL,
  modality text NOT NULL,
  action text NOT NULL,
  leg text NOT NULL,
  flagged boolean NOT NULL,
  confidence real,
  sim_in real,
  sim_out real,
  embed_band text,
  decisions_p real,
  decisions_band text,
  latency_ms integer NOT NULL,
  reason text,
  original_action text,
  embedding vector(768),
  message_id text,
  lang text,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

/** A verdict column's type, nullability, and position under `schema`, or undefined when absent. */
async function verdictColumn(
  pool: Pool,
  schema: string,
  column: string,
): Promise<{ ordinal: number; dataType: string; nullable: boolean } | undefined> {
  const result = await pool.query<{
    ordinal_position: number;
    data_type: string;
    is_nullable: string;
  }>(
    "SELECT ordinal_position, data_type, is_nullable FROM information_schema.columns" +
      " WHERE table_schema = $1 AND table_name = $2 AND column_name = $3",
    [schema, "asguard_verdicts", column],
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : { ordinal: row.ordinal_position, dataType: row.data_type, nullable: row.is_nullable === "YES" };
}

/** One row as pre-plan-9 code would have written it: only the NOT NULL columns it had. */
async function insertLegacyVerdict(pool: Pool, agent: string): Promise<void> {
  await pool.query(
    `INSERT INTO "asguard".asguard_verdicts
       (agent, identity_key, modality, action, leg, flagged, latency_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [agent, "legacy/identity", "text", "allow", "embed-text", false, 7],
  );
}

describePg("verdicts embed_model", () => {
  it("a fresh boot's verdicts table carries embed_model — nullable text, right after session_id", async () => {
    await withFreshDb("asguard_embed_model_fresh", async (pool) => {
      expect(await provisionStores(pool)).toEqual({ ok: true });

      // `lang` and `session_id` are the anchors the DDL sits the column against; `created_at`
      // stays last.
      const lang = await verdictColumn(pool, "asguard", "lang");
      expect(lang?.dataType).toBe("text");
      const sessionId = await verdictColumn(pool, "asguard", "session_id");
      expect(sessionId?.dataType).toBe("text");

      const embedModel = await verdictColumn(pool, "asguard", "embed_model");
      expect(embedModel?.dataType).toBe("text");
      expect(embedModel?.nullable).toBe(true); // NULL = no embedding, or provenance unknown
      expect(embedModel?.ordinal).toBe((sessionId?.ordinal ?? 0) + 1);
    });
  });

  it("a pre-plan-9 table gains embed_model at boot — twice, with its legacy row intact", async () => {
    await withFreshDb("asguard_embed_model_legacy", async (pool) => {
      // The database as it shipped before the column: extension, schema, old verdicts table.
      await pool.query(VECTOR_EXTENSION_DDL);
      await pool.query(createSchemaDdl("asguard"));
      await pool.query(PRE_PLAN9_VERDICTS_DDL);
      expect(await verdictColumn(pool, "asguard", "embed_model")).toBeUndefined();

      await insertLegacyVerdict(pool, "legacy/agent");

      // The boot DDL, run twice: the ALTER must be idempotent too.
      expect(await provisionStores(pool)).toEqual({ ok: true });
      expect(await provisionStores(pool)).toEqual({ ok: true });

      // The legacy row survived with embed_model NULL — an encoder the table cannot name,
      // the value the promote flow reads as "do not reuse this vector, re-embed".
      const embedModel = await verdictColumn(pool, "asguard", "embed_model");
      expect(embedModel?.dataType).toBe("text");
      expect(embedModel?.nullable).toBe(true);

      const row = await pool.query<Record<string, unknown>>(
        'SELECT agent, identity_key, action, latency_ms, embed_model FROM "asguard".asguard_verdicts WHERE agent = $1',
        ["legacy/agent"],
      );
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0]).toMatchObject({
        agent: "legacy/agent",
        identity_key: "legacy/identity",
        action: "allow",
        latency_ms: 7,
        embed_model: null,
      });
    });
  });
});

// The verdicts ledger's `session_id` column (plan B-0): the orchestrator carries the chat a
// verdict came from, so the ledger stores it. Same additive contract as `embed_model` — a
// table boot already created gains the column by ALTER, its rows standing with NULL.

/**
 * The verdicts DDL as it ships before `session_id`, copied verbatim on purpose: this text is
 * the fixture, pinning the pre-session shape exactly as real deployments hold it.
 */
const PRE_SESSION_VERDICTS_DDL = `CREATE TABLE IF NOT EXISTS "asguard".asguard_verdicts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  agent text NOT NULL,
  identity_key text NOT NULL,
  modality text NOT NULL,
  action text NOT NULL,
  leg text NOT NULL,
  flagged boolean NOT NULL,
  confidence real,
  sim_in real,
  sim_out real,
  embed_band text,
  decisions_p real,
  decisions_band text,
  latency_ms integer NOT NULL,
  reason text,
  original_action text,
  embedding vector(768),
  message_id text,
  lang text,
  embed_model text,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

describePg("verdicts session_id", () => {
  it("a fresh boot's verdicts table carries session_id — nullable text, right after lang", async () => {
    await withFreshDb("asguard_session_id_fresh", async (pool) => {
      expect(await provisionStores(pool)).toEqual({ ok: true });

      // `lang` is the anchor the DDL sits the new column against.
      const lang = await verdictColumn(pool, "asguard", "lang");
      expect(lang?.dataType).toBe("text");

      const sessionId = await verdictColumn(pool, "asguard", "session_id");
      expect(sessionId?.dataType).toBe("text");
      expect(sessionId?.nullable).toBe(true); // NULL = the verdict carried no session
      expect(sessionId?.ordinal).toBe((lang?.ordinal ?? 0) + 1);
    });
  });

  it("a pre-session table gains session_id — the boot DDL twice, with its existing row intact", async () => {
    await withFreshDb("asguard_session_id_legacy", async (pool) => {
      // The database as it ships before the column: extension, schema, yesterday's table.
      await pool.query(VECTOR_EXTENSION_DDL);
      await pool.query(createSchemaDdl("asguard"));
      await pool.query(PRE_SESSION_VERDICTS_DDL);
      expect(await verdictColumn(pool, "asguard", "session_id")).toBeUndefined();

      await insertLegacyVerdict(pool, "legacy/session/agent");

      // `CREATE TABLE IF NOT EXISTS` cannot widen the table; the additive ALTER does — twice.
      expect(await provisionVerdicts(pool)).toEqual({ ok: true });
      expect(await provisionVerdicts(pool)).toEqual({ ok: true });

      const sessionId = await verdictColumn(pool, "asguard", "session_id");
      expect(sessionId?.dataType).toBe("text");
      expect(sessionId?.nullable).toBe(true);

      // The row written before the column survived it, session_id NULL.
      const row = await pool.query<Record<string, unknown>>(
        'SELECT agent, identity_key, action, latency_ms, session_id FROM "asguard".asguard_verdicts WHERE agent = $1',
        ["legacy/session/agent"],
      );
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0]).toMatchObject({
        agent: "legacy/session/agent",
        identity_key: "legacy/identity",
        action: "allow",
        latency_ms: 7,
        session_id: null,
      });
    });
  });
});

// The verdicts ledger's session index (the verdict-feed filter): `recentVerdicts({ sessionId })`
// reads `WHERE session_id = $2 ORDER BY ts DESC, id DESC`, so the pair is provisioned as an
// index — same idempotent `CREATE INDEX IF NOT EXISTS` statement as the ts index, riding the
// same step list, so a table boot already made gains it at the next boot.

/** One index's key columns under `schema`, as `[name, descending]` in key order (pg_index truth). */
async function indexKeys(pool: Pool, schema: string, indexName: string): Promise<Array<[string, boolean]>> {
  // `indkey` names TABLE attributes, `indoption` rides beside it in the same order — so the
  // names resolve against the indexed table and the DESC bit (INDOPTION_DESC = 1) per key.
  // Both columns are `int2vector`, whose lower bound is 0, hence `indoption[ord - 1]` against
  // ordinality's 1-based `ord`.
  const result = await pool.query<{ name: string; descending: boolean }>(
    "SELECT a.attname AS name, ((i.indoption[k.ord - 1] & 1) = 1) AS descending" +
      " FROM pg_index i" +
      " JOIN pg_class ic ON ic.oid = i.indexrelid" +
      " JOIN pg_namespace n ON n.oid = ic.relnamespace" +
      " JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true" +
      " JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum" +
      " WHERE n.nspname = $1 AND ic.relname = $2 ORDER BY k.ord",
    [schema, indexName],
  );
  return result.rows.map((row) => [row.name, row.descending]);
}

describePg("verdicts session index", () => {
  it("a fresh boot indexes (session_id, ts DESC) — the filter leads, the order follows", async () => {
    await withFreshDb("asguard_session_idx_fresh", async (pool) => {
      // Twice, like boot is: the CREATE INDEX itself must be idempotent too.
      expect(await provisionStores(pool)).toEqual({ ok: true });
      expect(await provisionStores(pool)).toEqual({ ok: true });

      expect(await indexKeys(pool, "asguard", "asguard_verdicts_session_ts_idx")).toEqual([
        ["session_id", false],
        ["ts", true],
      ]);
      // The ts index stands beside it, still ascending — retention's column, untouched.
      expect(await indexKeys(pool, "asguard", "asguard_verdicts_ts_idx")).toEqual([["ts", false]]);
    });
  });

  it("a table provisioned before the index gains it at boot — with its existing row intact", async () => {
    await withFreshDb("asguard_session_idx_legacy", async (pool) => {
      // The database as a pre-index deployment holds it: extension, schema, yesterday's table.
      await pool.query(VECTOR_EXTENSION_DDL);
      await pool.query(createSchemaDdl("asguard"));
      await pool.query(PRE_SESSION_VERDICTS_DDL);
      expect(await indexKeys(pool, "asguard", "asguard_verdicts_session_ts_idx")).toEqual([]);

      await insertLegacyVerdict(pool, "legacy/index/agent");

      // The boot DDL, run twice: the index statement is additive, the row untouched.
      expect(await provisionVerdicts(pool)).toEqual({ ok: true });
      expect(await provisionVerdicts(pool)).toEqual({ ok: true });

      expect(await indexKeys(pool, "asguard", "asguard_verdicts_session_ts_idx")).toEqual([
        ["session_id", false],
        ["ts", true],
      ]);
      const row = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM "asguard".asguard_verdicts WHERE agent = $1',
        ["legacy/index/agent"],
      );
      expect(row.rows[0]?.n).toBe(1);
    });
  });

  it("a custom schema builds its own index, and telemetry: false withholds it like the table", async () => {
    await withFreshDb("asguard_session_idx_schema", async (pool) => {
      const SCHEMA = "asguard_test_session_idx";
      expect(await provisionStores(pool, { schema: SCHEMA })).toEqual({ ok: true });
      expect(await indexKeys(pool, SCHEMA, "asguard_verdicts_session_ts_idx")).toEqual([
        ["session_id", false],
        ["ts", true],
      ]);

      const off = "asguard_test_session_idx_off";
      expect(await provisionStores(pool, { schema: off, telemetry: false })).toEqual({ ok: true });
      expect(await indexKeys(pool, off, "asguard_verdicts_session_ts_idx")).toEqual([]);
    });
  });
});

// The verdicts ledger's v2 pair (`v2_p`/`v2_band`, the judge-pair twin): the twin leg bands a
// raw probability instead of returning a verdict, so the ledger stores the pair beside the v1
// one for a later calibration fit to read. Same additive contract as `embed_model` — a table
// boot already created gains both columns by ALTER, its rows standing with NULL (a verdict
// whose pipeline ran no v2 twin is a row with holes, like any partial verdict).

/**
 * The verdicts DDL as it ships before the v2 pair, copied verbatim on purpose: this text is
 * the fixture, pinning the pre-v2 shape exactly as real deployments hold it.
 */
const PRE_V2_VERDICTS_DDL = `CREATE TABLE IF NOT EXISTS "asguard".asguard_verdicts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  agent text NOT NULL,
  identity_key text NOT NULL,
  modality text NOT NULL,
  action text NOT NULL,
  leg text NOT NULL,
  flagged boolean NOT NULL,
  confidence real,
  sim_in real,
  sim_out real,
  embed_band text,
  decisions_p real,
  decisions_band text,
  latency_ms integer NOT NULL,
  reason text,
  original_action text,
  embedding vector(768),
  message_id text,
  lang text,
  session_id text,
  embed_model text,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

describePg("verdicts v2 pair columns", () => {
  it("a fresh boot's verdicts table carries v2_p real and v2_band text — nullable, appended last", async () => {
    await withFreshDb("asguard_v2_pair_fresh", async (pool) => {
      // Twice, like boot is: the ALTER must be idempotent too.
      expect(await provisionStores(pool)).toEqual({ ok: true });
      expect(await provisionStores(pool)).toEqual({ ok: true });

      // An ALTER cannot position a column, so the pair appends behind `created_at` — never
      // reorders anything a caller's `SELECT *` already counts on.
      const createdAt = await verdictColumn(pool, "asguard", "created_at");
      expect(createdAt).toBeDefined();

      const v2p = await verdictColumn(pool, "asguard", "v2_p");
      expect(v2p?.dataType).toBe("real");
      expect(v2p?.nullable).toBe(true); // NULL = the verdict ran no v2 twin
      expect(v2p?.ordinal).toBe((createdAt?.ordinal ?? 0) + 1);

      const v2band = await verdictColumn(pool, "asguard", "v2_band");
      expect(v2band?.dataType).toBe("text");
      expect(v2band?.nullable).toBe(true);
      expect(v2band?.ordinal).toBe((v2p?.ordinal ?? 0) + 1);
    });
  });

  it("a pre-v2 table gains both columns at boot — twice, with its legacy row intact and NULL", async () => {
    await withFreshDb("asguard_v2_pair_legacy", async (pool) => {
      // The database as it ships before the pair: extension, schema, yesterday's table.
      await pool.query(VECTOR_EXTENSION_DDL);
      await pool.query(createSchemaDdl("asguard"));
      await pool.query(PRE_V2_VERDICTS_DDL);
      expect(await verdictColumn(pool, "asguard", "v2_p")).toBeUndefined();
      expect(await verdictColumn(pool, "asguard", "v2_band")).toBeUndefined();

      await insertLegacyVerdict(pool, "legacy/v2/agent");

      // `CREATE TABLE IF NOT EXISTS` cannot widen the table; the additive ALTERs do — twice.
      expect(await provisionVerdicts(pool)).toEqual({ ok: true });
      expect(await provisionVerdicts(pool)).toEqual({ ok: true });

      const v2p = await verdictColumn(pool, "asguard", "v2_p");
      expect(v2p?.dataType).toBe("real");
      expect(v2p?.nullable).toBe(true);
      const v2band = await verdictColumn(pool, "asguard", "v2_band");
      expect(v2band?.dataType).toBe("text");
      expect(v2band?.nullable).toBe(true);

      // The row written before the pair survived it, both columns NULL — the pre-v2 verdicts
      // stay in the ledger, they simply name no twin probability for a fit to calibrate on.
      const row = await pool.query<Record<string, unknown>>(
        "SELECT agent, identity_key, action, latency_ms, v2_p, v2_band" +
          ' FROM "asguard".asguard_verdicts WHERE agent = $1',
        ["legacy/v2/agent"],
      );
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0]).toMatchObject({
        agent: "legacy/v2/agent",
        identity_key: "legacy/identity",
        action: "allow",
        latency_ms: 7,
        v2_p: null,
        v2_band: null,
      });
    });
  });
});

// The pair's DDL text, un-gated: the additive idiom is the whole contract (a pre-v2 table
// widens in place, nothing rewritten), so the statements are pinned verbatim.

describe("verdicts v2 pair DDL text", () => {
  it("the two ALTERs are ADD COLUMN IF NOT EXISTS — real then text, schema-qualified", () => {
    expect(verdictsV2PColumnDdl("asguard")).toBe(
      'ALTER TABLE "asguard".asguard_verdicts ADD COLUMN IF NOT EXISTS v2_p real',
    );
    expect(verdictsV2BandColumnDdl("asguard")).toBe(
      'ALTER TABLE "asguard".asguard_verdicts ADD COLUMN IF NOT EXISTS v2_band text',
    );
    // A custom schema qualifies ITS table — the functions build, they do not fork.
    expect(verdictsV2PColumnDdl("asguard_custom")).toContain('"asguard_custom".asguard_verdicts');
    expect(verdictsV2BandColumnDdl("asguard_custom")).toContain('"asguard_custom".asguard_verdicts');
  });
});

/**
 * A pool that must never be reached: the schema name is interpolated into statement text, so
 * a non-identifier must be refused before any connection — a caller-config error, never SQL.
 */
function poisonedPool(): { pool: Pool; attempts: () => number } {
  let attempts = 0;
  const pool = {
    query: async () => {
      attempts += 1;
      throw new Error("the schema guard must throw before the pool is touched");
    },
  } as unknown as Pool;
  return { pool, attempts: () => attempts };
}

describe("schema name validation", () => {
  it("an invalid schema name is rejected at construction, before any pool access", async () => {
    const { pool, attempts } = poisonedPool();

    const failure = await createPgStores({ pool }, { schema: "asguard; drop" })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("asguard; drop");
    expect(failure).not.toBeInstanceOf(AsguardPgError);
    expect(attempts()).toBe(0); // no statement — however hostile — ever reached the pool
  });

  it("the empty string is rejected too — absent means the default, empty means a typo", async () => {
    const { pool, attempts } = poisonedPool();

    const failure = await createPgStores({ pool }, { schema: "" })
      .then(() => null)
      .catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect(attempts()).toBe(0);
  });

  it("the guard holds on the standalone entry points as well — provision and retention", async () => {
    const provisionPool = poisonedPool();
    const provisionFailure = await provisionStores(provisionPool.pool, { schema: "asguard; drop" })
      .then(() => null)
      .catch((err: unknown) => err);
    expect(provisionFailure).toBeInstanceOf(Error);
    expect(provisionPool.attempts()).toBe(0);

    const retentionPool = poisonedPool();
    const retentionFailure = await runRetention(retentionPool.pool, { schema: "1bad" })
      .then(() => null)
      .catch((err: unknown) => err);
    expect(retentionFailure).toBeInstanceOf(Error);
    expect(retentionPool.attempts()).toBe(0);
  });

  it("a valid custom schema name constructs and reports provisioning normally", async () => {
    // No database listens here, yet the bundle boots (provisioning reports, never throws): a
    // VALID name passes the guard and reaches the normal fail-open path.
    const calls: string[] = [];
    const logger = { error: (message: string) => void calls.push(message) };
    const stores = await createPgStores(
      { connectionString: "postgres://postgres:asguard@127.0.0.1:5999/postgres" },
      { schema: "asguard_valid", logger },
    );
    expect(await stores.provision()).toEqual({ ok: false, error: expect.any(String) });
    expect(calls.some((message) => message.includes("provisioning failed"))).toBe(true);
    await stores.close();
  });
});

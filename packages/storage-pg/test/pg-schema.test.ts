// The storage amendment (2026-11-30): asguard's four tables do not live in `public` — they
// live under a dedicated schema, `"asguard"` by default, configurable with `opts.schema`.
// Every statement this package runs (the DDL, all four stores' SQL, retention's DELETE) is
// schema-qualified, so a consumer's own tables under the same schema are never touched and
// asguard's tables are invisible to anything else in `public`.
//
// Two blocks:
//   · the gated cases provision into a THROWAWAY database (pg-harness's `withFreshDb`) —
//     "asguard's tables are the only asguard tables, and public has none" is an assertion
//     about the whole database, so a clean slate is what makes it mean something;
//   · the schema-name guard cases run UN-gated, like the retention window guard they mirror:
//     a bad name must be refused in the caller's process, before any connection is opened,
//     so a poisoned pool proves the refusal never reached Postgres.
import { describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createPgStores } from "../src/create-pg-stores";
import { createSchemaDdl, provisionStores, VECTOR_EXTENSION_DDL } from "../src/schema";
import { runRetention } from "../src/retention";
import { AsguardPgError } from "../src/error";
import { describePg, withFreshDb } from "./pg-harness";

/** The four tables asguard provisions, sorted — the complete inventory of a full provision. */
const ALL_TABLES = [
  "asguard_agent_modes",
  "asguard_anchors",
  "asguard_drift",
  "asguard_verdicts",
];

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
  it("the default schema is asguard — the four tables land there and public keeps none", async () => {
    await withFreshDb("asguard_schema_default", async (pool) => {
      const status = await provisionStores(pool);
      expect(status).toEqual({ ok: true });

      expect(await tablesUnder(pool, "asguard")).toEqual(ALL_TABLES);
      // The load-bearing half: the stray public tables plan 4 created are gone for good —
      // a provisioned database has NO asguard table in public, under any name.
      expect(await tablesUnder(pool, "public")).toEqual([]);

      // regclass sees the qualified name, and the table answers to it.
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

      // A real bundle built against the custom schema: all four ports go through it.
      const stores = await createPgStores({ pool }, { schema: SCHEMA });
      try {
        await stores.anchorStore.upsert(anchorRow("schema/custom/anchors"));
        await stores.modeStore.set("schema/custom/agent", "enforce");
        await stores.driftStore.setStreak("schema/custom/identity", 2);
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

        // Every row is readable under the custom schema — and nowhere else. The unqualified
        // read fails, which is the proof the tables are not hiding in public or search_path.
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

      expect(await tablesUnder(pool, SCHEMA)).toEqual(ALL_TABLES.slice(0, 3));
      expect(await verdictsTable(pool, SCHEMA)).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// The verdicts ledger's `embed_model` column (plan 9). A stored vector is only
// reusable if the ledger can name the encoder that minted it (spec §5: reuse
// requires `embed_model` non-null AND corpus-consistent), so the column is part
// of the DDL — and a pre-plan-9 table, whose vectors carry no stamp at all,
// gains it by an additive ALTER that leaves its rows standing with NULL.
// ---------------------------------------------------------------------------

/**
 * The verdicts DDL as plan 4 through plan 8 shipped it — copied verbatim, on purpose: this
 * text is the fixture, and it pins the pre-plan-9 shape exactly as real deployments hold it
 * (no `embed_model`). Deliberately NOT built from `verdictsDdl`, which now creates the column
 * a table this old does not have.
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
  it("a fresh boot's verdicts table carries embed_model — nullable text, right after lang", async () => {
    await withFreshDb("asguard_embed_model_fresh", async (pool) => {
      expect(await provisionStores(pool)).toEqual({ ok: true });

      // `lang` is the anchor the DDL sits the new column against; `created_at` stays last.
      const lang = await verdictColumn(pool, "asguard", "lang");
      expect(lang?.dataType).toBe("text");

      const embedModel = await verdictColumn(pool, "asguard", "embed_model");
      expect(embedModel?.dataType).toBe("text");
      expect(embedModel?.nullable).toBe(true); // NULL = no embedding, or provenance unknown
      expect(embedModel?.ordinal).toBe((lang?.ordinal ?? 0) + 1);
    });
  });

  it("a pre-plan-9 table gains embed_model at boot — twice, with its legacy row intact", async () => {
    await withFreshDb("asguard_embed_model_legacy", async (pool) => {
      // The database as plan 8 left it: extension, schema, and the OLD verdicts table.
      await pool.query(VECTOR_EXTENSION_DDL);
      await pool.query(createSchemaDdl("asguard"));
      await pool.query(PRE_PLAN9_VERDICTS_DDL);
      expect(await verdictColumn(pool, "asguard", "embed_model")).toBeUndefined();

      // A row the old code wrote before the column existed — the row that must survive.
      await insertLegacyVerdict(pool, "legacy/agent");

      // The boot DDL, run as boot runs it — and run AGAIN, because provisioning over a
      // provisioned database is a no-op, not an error: the ALTER must be idempotent too.
      expect(await provisionStores(pool)).toEqual({ ok: true });
      expect(await provisionStores(pool)).toEqual({ ok: true });

      // The column exists, and the legacy row survived it with embed_model NULL — its vector
      // (had it one) was minted by an encoder the table cannot name, which is exactly the
      // value the promote flow reads as "do not reuse this vector, re-embed".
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

/**
 * A pool that must never be reached. The schema name is interpolated into statement text, so
 * a name that is not a plain identifier is refused in the caller's process — the same
 * contract the retention window guard holds, and for the same reason: the failure is a
 * caller-config error, not a transport failure, and it must never become SQL.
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
    // A caller-config error, not a transport failure: the five-code taxonomy stays closed.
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
    // No database listens here, so the bundle still boots (provisioning reports, never
    // throws) — which is the point: a VALID name passes the guard and reaches the normal
    // fail-open path, and only an invalid one is refused.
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

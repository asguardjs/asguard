import type { Pool } from "pg";

/**
 * The schema of record: the exact DDL every pg-backed asguard deployment runs, plus the
 * provisioners that execute it. Everything here is idempotent (`IF NOT EXISTS` throughout),
 * so provisioning is safe to re-run at boot, on a `provision()` call, or from a migration
 * script — a second run over a provisioned database is a no-op, not an error.
 *
 * Every statement is SCHEMA-QUALIFIED: asguard's tables live under a dedicated schema —
 * `"asguard"` unless the caller configures another — and never in `public`, so they coexist
 * with the consumer's own tables and nothing else in the database sees them. The builders
 * below take that schema and emit the quoted, qualified statements; the exported `*_DDL`
 * constants are those statements for the DEFAULT schema, which is what a migration system
 * embedding the default deployment needs. A deployment with a custom schema calls the same
 * builders with its name instead of copying the DDL — the schema of record stays here.
 *
 * Statements are kept as separate strings rather than one multi-statement blob: each runs
 * on its own, so a failure points at the one statement that caused it, and the provisioner
 * reports that statement's raw pg message verbatim (mapped to `{ ok: false, error }` —
 * provisioning reports, it never throws). Every provisioner also runs
 * `CREATE EXTENSION IF NOT EXISTS vector` first, because the `vector(768)` columns in the
 * anchors and verdicts DDL cannot be created (or even parsed) without it. Note the
 * extension must be *available* on the server for that statement to succeed — on a server
 * without pgvector installed the statement fails and provisioning reports it; installing
 * the extension server-wide is a deployment step, never something DDL can do.
 */

/** The schema asguard's tables live under when the caller does not name one. */
export const DEFAULT_PG_SCHEMA = "asguard";

/**
 * A schema name must be a plain SQL identifier, because it is interpolated into statement
 * text (identifiers cannot be query parameters in pg). Anything outside this pattern —
 * quoting, whitespace, an injection attempt, an empty string — is refused in the caller's
 * process, before any connection is opened.
 */
const SCHEMA_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Refuse a schema name that cannot be a plain identifier. Plain `Error`, not an
 * `AsguardPgError`: the failure never reached Postgres, and the five-code taxonomy
 * describes transport failures — this is a caller-config error, exactly like the retention
 * window guard. Thrown before the pool is touched.
 */
export function assertSchemaName(schema: string): void {
  if (!SCHEMA_NAME_PATTERN.test(schema)) {
    throw new Error(
      `asguard storage-pg: schema must match /^[A-Za-z_][A-Za-z0-9_]*$/ — received ${JSON.stringify(schema)}`,
    );
  }
}

/** The quoted, qualified name of one of asguard's tables under `schema`. */
function qualified(schema: string, table: string): string {
  return `"${schema}".${table}`;
}

/** Result of any provisioner: `{ ok: true }`, or the raw pg failure message — never a throw. */
export type ProvisionResult = { ok: true } | { ok: false; error: string };

/** pgvector must be loadable before anything that declares a `vector` column runs. */
export const VECTOR_EXTENSION_DDL = "CREATE EXTENSION IF NOT EXISTS vector";

/** The schema itself is the first statement every provisioner runs — idempotent, like the rest. */
export function createSchemaDdl(schema: string): string {
  return `CREATE SCHEMA IF NOT EXISTS "${schema}"`;
}

/** The anchor corpus: dedupe-by-id upserts, 768-dim embeddings, version-stamped. */
export function anchorsDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualified(schema, "asguard_anchors")} (
  id text PRIMARY KEY,
  modality text NOT NULL,
  cluster text NOT NULL,
  utterance text NOT NULL,
  embedding vector(768) NOT NULL,
  corpus_version text NOT NULL,
  model_version text NOT NULL,
  pack_id text,
  pack_version text,
  created_at timestamptz NOT NULL DEFAULT now()
)`;
}

/** Index names follow their table's schema, so only the table reference needs qualifying. */
export function anchorsIndexDdl(schema: string): string {
  return `CREATE INDEX IF NOT EXISTS asguard_anchors_modality_idx ON ${qualified(schema, "asguard_anchors")} (modality)`;
}

/** Per-agent mode overrides; the CHECK pins the three modes core's GuardMode admits. */
export function modesDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualified(schema, "asguard_agent_modes")} (
  agent text PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('shadow','enforce','disabled')),
  updated_at timestamptz,
  updated_by text
)`;
}

/** Per-identity drift streaks and block windows. */
export function driftDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualified(schema, "asguard_drift")} (
  identity_key text PRIMARY KEY,
  streak integer NOT NULL DEFAULT 0,
  blocked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;
}

/** The telemetry ledger: one row per verdict, kept only when telemetry is enabled. */
export function verdictsDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualified(schema, "asguard_verdicts")} (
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
}

/**
 * The plan-9 migration for a table `verdictsDdl` declined to create because it was already
 * there: `CREATE TABLE IF NOT EXISTS` cannot widen an existing verdicts table, so the boot
 * chain runs this ALTER right after it and every pre-plan-9 deployment gains the column at
 * its next boot. Idempotent like the rest of the chain (`ADD COLUMN IF NOT EXISTS`) and
 * purely additive — the rows the ledger already holds survive it with `embed_model` NULL,
 * which is the honest value: their vectors were minted by an encoder the table cannot name.
 */
export function verdictsEmbedModelDdl(schema: string): string {
  return `ALTER TABLE ${qualified(schema, "asguard_verdicts")} ADD COLUMN IF NOT EXISTS embed_model text`;
}

/** Retention (Task 9) deletes by `ts`, so that column carries the only index. */
export function verdictsTsIndexDdl(schema: string): string {
  return `CREATE INDEX IF NOT EXISTS asguard_verdicts_ts_idx ON ${qualified(schema, "asguard_verdicts")} (ts)`;
}

/**
 * The default deployment's schema of record — what `ANCHORS_DDL` et al. always were, now
 * named. Consumers with a custom schema build their statements from the functions above.
 */
export const ANCHORS_DDL = anchorsDdl(DEFAULT_PG_SCHEMA);
export const ANCHORS_INDEX_DDL = anchorsIndexDdl(DEFAULT_PG_SCHEMA);
export const MODES_DDL = modesDdl(DEFAULT_PG_SCHEMA);
export const DRIFT_DDL = driftDdl(DEFAULT_PG_SCHEMA);
export const VERDICTS_DDL = verdictsDdl(DEFAULT_PG_SCHEMA);
export const VERDICTS_TS_INDEX_DDL = verdictsTsIndexDdl(DEFAULT_PG_SCHEMA);

/** Each provisioner's statements, in order: the schema, the extension, then that store's DDL. */
function anchorsSteps(schema: string): string[] {
  return [createSchemaDdl(schema), VECTOR_EXTENSION_DDL, anchorsDdl(schema), anchorsIndexDdl(schema)];
}
function modesSteps(schema: string): string[] {
  return [createSchemaDdl(schema), VECTOR_EXTENSION_DDL, modesDdl(schema)];
}
function driftSteps(schema: string): string[] {
  return [createSchemaDdl(schema), VECTOR_EXTENSION_DDL, driftDdl(schema)];
}
function verdictsSteps(schema: string): string[] {
  return [
    createSchemaDdl(schema),
    VECTOR_EXTENSION_DDL,
    verdictsDdl(schema),
    verdictsEmbedModelDdl(schema),
    verdictsTsIndexDdl(schema),
  ];
}

/** pg errors arrive as `Error` here; anything else is stringified as-is. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Run each statement in order; the first failure is returned verbatim, nothing is retried. */
async function runSteps(pool: Pool, steps: string[]): Promise<ProvisionResult> {
  for (const sql of steps) {
    try {
      await pool.query(sql);
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
  return { ok: true };
}

/** Anchors table + its modality index (extension first — the embedding column needs it). */
export function provisionAnchors(pool: Pool, schema: string = DEFAULT_PG_SCHEMA): Promise<ProvisionResult> {
  assertSchemaName(schema);
  return runSteps(pool, anchorsSteps(schema));
}

/** Agent-modes table (extension first, for uniformity with its siblings). */
export function provisionModes(pool: Pool, schema: string = DEFAULT_PG_SCHEMA): Promise<ProvisionResult> {
  assertSchemaName(schema);
  return runSteps(pool, modesSteps(schema));
}

/** Drift table (extension first, for uniformity with its siblings). */
export function provisionDrift(pool: Pool, schema: string = DEFAULT_PG_SCHEMA): Promise<ProvisionResult> {
  assertSchemaName(schema);
  return runSteps(pool, driftSteps(schema));
}

/** Verdicts table + its ts index — the telemetry block (extension first, `vector` column). */
export function provisionVerdicts(pool: Pool, schema: string = DEFAULT_PG_SCHEMA): Promise<ProvisionResult> {
  assertSchemaName(schema);
  return runSteps(pool, verdictsSteps(schema));
}

/** `telemetry: false` withholds the verdicts ledger entirely — no table, no index, no rows. */
export interface ProvisionOpts {
  telemetry?: boolean;
  /** The schema to provision under. Absent → `DEFAULT_PG_SCHEMA` (`asguard`). */
  schema?: string;
}

/**
 * Provision everything the four stores need: anchors, modes, drift always; the verdicts
 * ledger only when telemetry is on (`opts.telemetry !== false`, so absent means on — the
 * ship-state collects). Stops at the first failure and returns it; re-running over a
 * provisioned database is a no-op.
 */
export async function provisionStores(pool: Pool, opts?: ProvisionOpts): Promise<ProvisionResult> {
  const schema = opts?.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);

  const steps: Array<(pool: Pool, schema: string) => Promise<ProvisionResult>> = [
    provisionAnchors,
    provisionModes,
    provisionDrift,
  ];
  if (opts?.telemetry !== false) steps.push(provisionVerdicts);

  for (const step of steps) {
    const result = await step(pool, schema);
    if (!result.ok) return result;
  }
  return { ok: true };
}

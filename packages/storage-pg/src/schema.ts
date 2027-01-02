import type { Pool } from "pg";

/**
 * The schema of record: idempotent DDL (`IF NOT EXISTS` throughout), schema-qualified — never
 * in `public` — and run statement-at-a-time so a failure names its statement; provisioners
 * report `{ ok: false, error }`, never throw. `CREATE EXTENSION vector` runs first.
 */

/** The schema asguard's tables live under when the caller does not name one. */
export const DEFAULT_PG_SCHEMA = "asguard";

/**
 * A plain SQL identifier only: the name is interpolated into statement text (identifiers
 * cannot be query parameters), so anything else is refused in the caller's process.
 */
const SCHEMA_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Plain `Error`, not `AsguardPgError`: the failure never reached Postgres, and the five-code
 * taxonomy describes transport failures.
 */
export function assertSchemaName(schema: string): void {
  if (!SCHEMA_NAME_PATTERN.test(schema)) {
    throw new Error(
      `asguard storage-pg: schema must match /^[A-Za-z_][A-Za-z0-9_]*$/ — received ${JSON.stringify(schema)}`,
    );
  }
}

function qualified(schema: string, table: string): string {
  return `"${schema}".${table}`;
}

/** Result of any provisioner: `{ ok: true }`, or the raw pg failure message — never a throw. */
export type ProvisionResult = { ok: true } | { ok: false; error: string };

/** pgvector must be loadable before anything that declares a `vector` column runs. */
export const VECTOR_EXTENSION_DDL = "CREATE EXTENSION IF NOT EXISTS vector";

/** The schema itself, idempotent like the rest. */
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

/**
 * The per-agent fail-mode switch. The CHECK pins the two modes core's FailMode admits, because
 * the API layers are not the only writers — an external psql or migration write can reach the
 * table directly, and a value outside the pair would silently become a third behaviour that
 * neither the guard nor an operator surface has a name for.
 */
export function failModesDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualified(schema, "asguard_fail_modes")} (
  agent text PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('open','closed')),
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

/**
 * Per-agent judge-band overrides — the LLM pair the orchestrator lays over the config globals.
 * `IF NOT EXISTS` is the whole additive contract, and the table needs none of it: it ships
 * whole from birth, so a deployment that predates this table simply gains it at the next boot
 * and one that has it keeps it untouched. The PK is the only index — one row per agent, read
 * by that key alone, nothing to scan or order. NOT the telemetry block: withholding the
 * ledger does not withhold an operator's bands. The CHECK pins what the API validates — both
 * bands inside [0, 1] and the allow band strictly above the block band — because the API
 * layers are not the only writers: an external psql or migration write can reach the table
 * directly, and the constraint (the same posture as `asguard_agent_modes`' mode CHECK) keeps
 * the pair it lands ordered and finite.
 */
export function thresholdsDdl(schema: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualified(schema, "asguard_thresholds")} (
  agent text PRIMARY KEY,
  llm_allow real NOT NULL,
  llm_block real NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (llm_allow >= 0 AND llm_allow <= 1 AND llm_block >= 0 AND llm_block <= 1 AND llm_allow > llm_block)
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
  -- true when the verdict exists only because the guard could not evaluate: a port was down,
  -- timed out, or answered garbage. Its own column, NOT a reuse of flagged — flagged means
  -- "allowed despite a signal", which an earned allow can also be. NULL on rows older than it.
  failed_open boolean,
  embedding vector(768),
  message_id text,
  lang text,
  session_id text,
  embed_model text,
  created_at timestamptz NOT NULL DEFAULT now()
)`;
}

/**
 * `CREATE TABLE IF NOT EXISTS` cannot widen an existing verdicts table, so boot runs this
 * ALTER after it. Additive: pre-plan-9 rows survive with `embed_model` NULL — their vectors
 * were minted by an encoder the table cannot name.
 */
export function verdictsEmbedModelDdl(schema: string): string {
  return `ALTER TABLE ${qualified(schema, "asguard_verdicts")} ADD COLUMN IF NOT EXISTS embed_model text`;
}

/**
 * Same additive contract: the ALTER runs after the CREATE, so a table boot already made gains
 * `failed_open` with its rows standing. Pre-column rows read NULL rather than false — they are
 * not "known not to have failed open", they are "from before anyone asked", and the distinction
 * keeps a historical count from reading as zero.
 */
export function verdictsFailedOpenDdl(schema: string): string {
  return `ALTER TABLE ${qualified(schema, "asguard_verdicts")} ADD COLUMN IF NOT EXISTS failed_open boolean`;
}

/**
 * Same additive contract as `embed_model`: the ALTER runs after the CREATE, so a table boot
 * already made gains `session_id` with its rows standing — pre-column rows read NULL, the
 * verdicts that predate session attribution.
 */
export function verdictsSessionIdDdl(schema: string): string {
  return `ALTER TABLE ${qualified(schema, "asguard_verdicts")} ADD COLUMN IF NOT EXISTS session_id text`;
}

/**
 * Same additive contract as `session_id`: the judge-pair twin's raw probability — the twin
 * bands it instead of verdicting on it, so the pair is telemetry only. A verdict whose
 * pipeline ran no v2 twin has nothing to store; its rows read NULL and a calibration fit
 * simply skips them.
 */
export function verdictsV2PColumnDdl(schema: string): string {
  return `ALTER TABLE ${qualified(schema, "asguard_verdicts")} ADD COLUMN IF NOT EXISTS v2_p real`;
}

/** The twin's band, beside `v2_p` — same additive contract, same NULL for a twin-less verdict. */
export function verdictsV2BandColumnDdl(schema: string): string {
  return `ALTER TABLE ${qualified(schema, "asguard_verdicts")} ADD COLUMN IF NOT EXISTS v2_band text`;
}

/** Retention (Task 9) deletes by `ts`, so the column carries an index of its own. */
export function verdictsTsIndexDdl(schema: string): string {
  return `CREATE INDEX IF NOT EXISTS asguard_verdicts_ts_idx ON ${qualified(schema, "asguard_verdicts")} (ts)`;
}

/**
 * The session-scoped feed's index: `recentVerdicts({ sessionId })` reads
 * `WHERE session_id = $2 ORDER BY ts DESC, id DESC`, so the filter column leads and `ts`
 * follows — the filter becomes an index scan over that one session's rows instead of a scan
 * of the whole ledger (the `id` tiebreak stays out of the key; pg sorts the survivors).
 * Same idempotent provisioning as ts_idx — a table boot already made gains it at the next
 * boot, and an unfiltered read never consults it.
 */
export function verdictsSessionTsIndexDdl(schema: string): string {
  return `CREATE INDEX IF NOT EXISTS asguard_verdicts_session_ts_idx ON ${qualified(schema, "asguard_verdicts")} (session_id, ts DESC)`;
}

/** The default schema's statements; custom schemas build from the functions above. */
export const ANCHORS_DDL = anchorsDdl(DEFAULT_PG_SCHEMA);
export const ANCHORS_INDEX_DDL = anchorsIndexDdl(DEFAULT_PG_SCHEMA);
export const MODES_DDL = modesDdl(DEFAULT_PG_SCHEMA);

/** The fail-mode switch's DDL, for a caller that provisions one store at a time. */
export const FAIL_MODES_DDL = failModesDdl(DEFAULT_PG_SCHEMA);
export const DRIFT_DDL = driftDdl(DEFAULT_PG_SCHEMA);
export const THRESHOLDS_DDL = thresholdsDdl(DEFAULT_PG_SCHEMA);
export const VERDICTS_DDL = verdictsDdl(DEFAULT_PG_SCHEMA);
export const VERDICTS_TS_INDEX_DDL = verdictsTsIndexDdl(DEFAULT_PG_SCHEMA);
export const VERDICTS_SESSION_TS_INDEX_DDL = verdictsSessionTsIndexDdl(DEFAULT_PG_SCHEMA);

/** Each provisioner's statements, in order: the schema, the extension, then that store's DDL. */
function anchorsSteps(schema: string): string[] {
  return [createSchemaDdl(schema), VECTOR_EXTENSION_DDL, anchorsDdl(schema), anchorsIndexDdl(schema)];
}
function modesSteps(schema: string): string[] {
  return [createSchemaDdl(schema), VECTOR_EXTENSION_DDL, modesDdl(schema)];
}
function failModesSteps(schema: string): string[] {
  return [createSchemaDdl(schema), failModesDdl(schema)];
}
function driftSteps(schema: string): string[] {
  return [createSchemaDdl(schema), VECTOR_EXTENSION_DDL, driftDdl(schema)];
}
function thresholdsSteps(schema: string): string[] {
  return [createSchemaDdl(schema), VECTOR_EXTENSION_DDL, thresholdsDdl(schema)];
}
function verdictsSteps(schema: string): string[] {
  return [
    createSchemaDdl(schema),
    VECTOR_EXTENSION_DDL,
    verdictsDdl(schema),
    verdictsEmbedModelDdl(schema),
    verdictsSessionIdDdl(schema),
    verdictsFailedOpenDdl(schema),
    verdictsV2PColumnDdl(schema),
    verdictsV2BandColumnDdl(schema),
    verdictsTsIndexDdl(schema),
    verdictsSessionTsIndexDdl(schema),
  ];
}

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

/** Fail-mode switch table — the operator's call on what a model outage costs. */
export function provisionFailModes(pool: Pool, schema: string = DEFAULT_PG_SCHEMA): Promise<ProvisionResult> {
  assertSchemaName(schema);
  return runSteps(pool, failModesSteps(schema));
}

/** Drift table (extension first, for uniformity with its siblings). */
export function provisionDrift(pool: Pool, schema: string = DEFAULT_PG_SCHEMA): Promise<ProvisionResult> {
  assertSchemaName(schema);
  return runSteps(pool, driftSteps(schema));
}

/** Thresholds table (extension first, for uniformity with its siblings). */
export function provisionThresholds(pool: Pool, schema: string = DEFAULT_PG_SCHEMA): Promise<ProvisionResult> {
  assertSchemaName(schema);
  return runSteps(pool, thresholdsSteps(schema));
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
 * Anchors, modes, drift, thresholds always; the verdicts ledger when telemetry is on (absent
 * means on). Stops at the first failure and returns it; re-running is a no-op.
 */
export async function provisionStores(pool: Pool, opts?: ProvisionOpts): Promise<ProvisionResult> {
  const schema = opts?.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);

  const steps: Array<(pool: Pool, schema: string) => Promise<ProvisionResult>> = [
    provisionAnchors,
    provisionModes,
    provisionDrift,
    provisionFailModes,
    provisionThresholds,
  ];
  if (opts?.telemetry !== false) steps.push(provisionVerdicts);

  for (const step of steps) {
    const result = await step(pool, schema);
    if (!result.ok) return result;
  }
  return { ok: true };
}

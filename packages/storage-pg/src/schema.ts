import type { Pool } from "pg";

/**
 * The schema of record: the exact DDL every pg-backed asguard deployment runs, plus the
 * provisioners that execute it. Everything here is idempotent (`IF NOT EXISTS` throughout),
 * so provisioning is safe to re-run at boot, on a `provision()` call, or from a migration
 * script — a second run over a provisioned database is a no-op, not an error.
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

/** Result of any provisioner: `{ ok: true }`, or the raw pg failure message — never a throw. */
export type ProvisionResult = { ok: true } | { ok: false; error: string };

/** pgvector must be loadable before anything that declares a `vector` column runs. */
export const VECTOR_EXTENSION_DDL = "CREATE EXTENSION IF NOT EXISTS vector";

/** The anchor corpus: dedupe-by-id upserts, 768-dim embeddings, version-stamped. */
export const ANCHORS_DDL = `CREATE TABLE IF NOT EXISTS asguard_anchors (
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

export const ANCHORS_INDEX_DDL =
  "CREATE INDEX IF NOT EXISTS asguard_anchors_modality_idx ON asguard_anchors (modality)";

/** Per-agent mode overrides; the CHECK pins the three modes core's GuardMode admits. */
export const MODES_DDL = `CREATE TABLE IF NOT EXISTS asguard_agent_modes (
  agent text PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('shadow','enforce','disabled')),
  updated_at timestamptz,
  updated_by text
)`;

/** Per-identity drift streaks and block windows. */
export const DRIFT_DDL = `CREATE TABLE IF NOT EXISTS asguard_drift (
  identity_key text PRIMARY KEY,
  streak integer NOT NULL DEFAULT 0,
  blocked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** The telemetry ledger: one row per verdict, kept only when telemetry is enabled. */
export const VERDICTS_DDL = `CREATE TABLE IF NOT EXISTS asguard_verdicts (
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

/** Retention (Task 9) deletes by `ts`, so that column carries the only index. */
export const VERDICTS_TS_INDEX_DDL =
  "CREATE INDEX IF NOT EXISTS asguard_verdicts_ts_idx ON asguard_verdicts (ts)";

/** The anchors' load path filters by modality. */
const ANCHOR_STEPS = [VECTOR_EXTENSION_DDL, ANCHORS_DDL, ANCHORS_INDEX_DDL];
const MODE_STEPS = [VECTOR_EXTENSION_DDL, MODES_DDL];
const DRIFT_STEPS = [VECTOR_EXTENSION_DDL, DRIFT_DDL];
const VERDICT_STEPS = [VECTOR_EXTENSION_DDL, VERDICTS_DDL, VERDICTS_TS_INDEX_DDL];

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
export function provisionAnchors(pool: Pool): Promise<ProvisionResult> {
  return runSteps(pool, ANCHOR_STEPS);
}

/** Agent-modes table (extension first, for uniformity with its siblings). */
export function provisionModes(pool: Pool): Promise<ProvisionResult> {
  return runSteps(pool, MODE_STEPS);
}

/** Drift table (extension first, for uniformity with its siblings). */
export function provisionDrift(pool: Pool): Promise<ProvisionResult> {
  return runSteps(pool, DRIFT_STEPS);
}

/** Verdicts table + its ts index — the telemetry block (extension first, `vector` column). */
export function provisionVerdicts(pool: Pool): Promise<ProvisionResult> {
  return runSteps(pool, VERDICT_STEPS);
}

/** `telemetry: false` withholds the verdicts ledger entirely — no table, no index, no rows. */
export interface ProvisionOpts {
  telemetry?: boolean;
}

/**
 * Provision everything the four stores need: anchors, modes, drift always; the verdicts
 * ledger only when telemetry is on (`opts.telemetry !== false`, so absent means on — the
 * ship-state collects). Stops at the first failure and returns it; re-running over a
 * provisioned database is a no-op.
 */
export async function provisionStores(pool: Pool, opts?: ProvisionOpts): Promise<ProvisionResult> {
  const steps: Array<(pool: Pool) => Promise<ProvisionResult>> = [
    provisionAnchors,
    provisionModes,
    provisionDrift,
  ];
  if (opts?.telemetry !== false) steps.push(provisionVerdicts);

  for (const step of steps) {
    const result = await step(pool);
    if (!result.ok) return result;
  }
  return { ok: true };
}

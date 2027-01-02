import type { Pool } from "pg";
import type { Verdict, VerdictSink } from "@asguardjs/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";
import { toPgVector } from "./serialize";

/**
 * The telemetry ledger's writer: one row per verdict, no content column — bands and
 * latencies are analyzable without a stored utterance. Two fixed statement shapes
 * (with/without embedding) are built once; `embed_model` rides the with-embedding shape alone.
 */

/**
 * Wider, not narrower, than the port input — which is what keeps the sink assignable to
 * core's `VerdictSink`.
 */
export type PgSinkInput = Verdict & { agent: string; identityKey: string } & {
  /** The derived embedding, when a leg produced one — stored for later similarity reads. */
  embedding?: { vector: Float32Array; modelVersion: string };
  messageId?: string;
  lang?: string;
  /** The chat session the verdict came from, when the caller names one. */
  sessionId?: string;
};

/** Every column a verdict row carries, in binding order. */
const VERDICT_COLUMNS = [
  "agent", "identity_key", "modality", "action", "leg", "flagged", "confidence",
  "sim_in", "sim_out", "embed_band", "decisions_p", "decisions_band", "v2_p", "v2_band",
  "latency_ms", "reason", "original_action", "failed_open", "message_id", "lang", "session_id",
] as const;

const EMBEDDING_COLUMN = "embedding";

const EMBED_MODEL_COLUMN = "embed_model";

const TABLE = (schema: string): string => `"${schema}".asguard_verdicts`;

/**
 * Every column name comes from the literals above — nothing a caller sends reaches the
 * statement text; values ride as numbered parameters, only the table name is interpolated.
 */
function buildInsertSql(withEmbedding: boolean, schema: string): string {
  const columns = withEmbedding
    ? [...VERDICT_COLUMNS, EMBED_MODEL_COLUMN, EMBEDDING_COLUMN]
    : [...VERDICT_COLUMNS];
  const placeholders = columns.map((column, index) =>
    column === EMBEDDING_COLUMN ? `$${index + 1}::vector` : `$${index + 1}`,
  );
  return `INSERT INTO ${TABLE(schema)} (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`;
}

/** Sink-path pool errors → `PG_UNREACHABLE`, original message, original error as `cause`. */
function wrapPgError(err: unknown): AsguardPgError {
  const failure = new AsguardPgError(
    "PG_UNREACHABLE",
    err instanceof Error ? err.message : String(err),
  );
  failure.cause = err;
  return failure;
}

export interface PgVerdictSinkOpts {
  /** The schema `asguard_verdicts` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/** Absent band fields, reason, and extras store NULL — a partial verdict is a row with holes. */
export function createPgVerdictSink(pool: Pool, opts: PgVerdictSinkOpts = {}): VerdictSink {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  const INSERT_SQL = buildInsertSql(false, schema);
  const INSERT_WITH_EMBEDDING_SQL = buildInsertSql(true, schema);
  return {
    async write(verdict: PgSinkInput): Promise<void> {
      const bands = verdict.bands ?? {};
      // signals is open-ended (`Record<string, unknown>`), so only a string value qualifies.
      const originalAction =
        typeof verdict.signals?.originalAction === "string" ? verdict.signals.originalAction : null;
      const embedding = verdict.embedding;

      const values: unknown[] = [
        verdict.agent,
        verdict.identityKey,
        verdict.modality,
        verdict.action,
        verdict.leg,
        verdict.flagged,
        verdict.confidence,
        bands.simIn ?? null,
        bands.simOut ?? null,
        bands.embedBand ?? null,
        bands.decisionsP ?? null,
        bands.decisionsBand ?? null,
        bands.v2P ?? null, // the v2 twin's pair — telemetry a later calibration fit reads
        bands.v2Band ?? null,
        Math.round(verdict.latencyMs), // integer column — a fractional latency rounds, never truncates
        verdict.reason ?? null,
        originalAction,
        verdict.failedOpen ?? null,
        verdict.messageId ?? null,
        verdict.lang ?? null,
        verdict.sessionId ?? null,
      ];
      // The stamp precedes its vector in the column list, so it binds first. `?? null` is the
      // fail-safe: NULL is what downstream must treat as "re-embed, do not reuse".
      if (embedding !== undefined) {
        values.push(embedding.modelVersion ?? null, toPgVector(embedding.vector));
      }

      try {
        await pool.query(
          embedding === undefined ? INSERT_SQL : INSERT_WITH_EMBEDDING_SQL,
          values,
        );
      } catch (err) {
        throw wrapPgError(err);
      }
    },
  };
}

import type { Pool } from "pg";
import type { Verdict, VerdictSink } from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";
import { toPgVector } from "./serialize";

/**
 * The telemetry ledger's writer: one row per verdict, on `asguard_verdicts` under the
 * configured schema. The port only
 * promises to accept, and the pg sink accepts more than the port names — the legs' band
 * fields (`bands`), the redirect reason, the pre-deflection action off `signals`, and the
 * extended-embedding extras (`embedding`, `messageId`, `lang`) all land in their own columns.
 * What it never accepts is the user's words: the table has no content column (the column list
 * is pinned by schema.ts's verdicts DDL — the schema of record this sink writes), so a verdict
 * can be analyzed — bands, latencies, actions — without any utterance being stored next to it.
 *
 * One statement per write, parameterized end to end. Column names are literals in this file,
 * never caller data; the only shape difference is the embedding, whose placeholder carries
 * the `::vector` cast and which is bound only when the verdict supplies one — so the two
 * statement shapes (with / without embedding) are fixed code paths, built once at module
 * load. The embedding's `modelVersion` (part of the input — the shape every embedding port
 * returns) rides the with-embedding shape alone as `embed_model`: a row only knows what
 * minted its vector when the row has a vector. NULL there means no embedding was stored —
 * or the row predates the column, which the additive ALTER leaves standing — and both are
 * "provenance unknown", the state the promote flow must never reuse a vector from.
 */

/**
 * What a verdict arrives as: core's port input (`Verdict` plus the two identity fields the
 * caller adds) widened with the derived-embedding extras. Wider, not narrower — every input
 * the port admits is one this store accepts, which is what keeps the sink assignable to
 * core's `VerdictSink`.
 */
export type PgSinkInput = Verdict & { agent: string; identityKey: string } & {
  /** The derived embedding, when a leg produced one — stored for later similarity reads. */
  embedding?: { vector: Float32Array; modelVersion: string };
  messageId?: string;
  lang?: string;
};

/**
 * Every column a verdict row carries, in binding order. Both statement shapes write these;
 * the with-embedding shape appends the two embedding columns below — a row without a vector
 * has no encoder to name, so `embed_model` stays NULL beside its NULL `embedding`.
 */
const VERDICT_COLUMNS = [
  "agent", "identity_key", "modality", "action", "leg", "flagged", "confidence",
  "sim_in", "sim_out", "embed_band", "decisions_p", "decisions_band", "latency_ms",
  "reason", "original_action", "message_id", "lang",
] as const;

/** The vector column, present in the with-embedding shape only — the one cast placeholder. */
const EMBEDDING_COLUMN = "embedding";

/** The encoder stamp, appended by the with-embedding shape right before the vector it names. */
const EMBED_MODEL_COLUMN = "embed_model";

/** `"schema".asguard_verdicts` — both statement shapes are qualified by the sink's schema. */
const TABLE = (schema: string): string => `"${schema}".asguard_verdicts`;

/**
 * Build one of the sink's two fixed statement shapes. Every name comes from the literals
 * above — nothing a caller sends can reach the statement text; values ride as numbered
 * parameters, and the embedding's placeholder is the one cast (`::vector`), since pgvector
 * takes that column as its text literal. Only the table's own schema-qualified name is
 * interpolated into the text.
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

/**
 * Sink-path pool errors arrive as one thing: `PG_UNREACHABLE`, the original message, the
 * original error preserved as `cause`. A constraint violation is not a transport failure,
 * but it is not a new code either — the five-code taxonomy stays closed, and the real pg
 * error rides in `cause`. The constructor takes no options bag, so `cause` is attached by
 * hand — the `AsguardPgError` class stays 15 duplicated lines by design.
 */
function wrapPgError(err: unknown): AsguardPgError {
  const failure = new AsguardPgError(
    "PG_UNREACHABLE",
    err instanceof Error ? err.message : String(err),
  );
  failure.cause = err;
  return failure;
}

/** Options for the pg verdict sink. */
export interface PgVerdictSinkOpts {
  /** The schema `asguard_verdicts` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/**
 * The pg `VerdictSink`: `write` accepts the widened input and resolves once the row is in.
 * Absent band fields, reason, and extras store NULL — a partial verdict is a row with holes,
 * not a failure, because the ledger's job is to record what the cascade actually produced.
 */
export function createPgVerdictSink(pool: Pool, opts: PgVerdictSinkOpts = {}): VerdictSink {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  const INSERT_SQL = buildInsertSql(false, schema);
  const INSERT_WITH_EMBEDDING_SQL = buildInsertSql(true, schema);
  return {
    async write(verdict: PgSinkInput): Promise<void> {
      const bands = verdict.bands ?? {};
      // `originalAction` is what the verdict would have been before the deflection; the
      // signals bag is open-ended (`Record<string, unknown>`), so only a string qualifies.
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
        Math.round(verdict.latencyMs), // integer column — a fractional latency rounds, never truncates
        verdict.reason ?? null,
        originalAction,
        verdict.messageId ?? null,
        verdict.lang ?? null,
      ];
      // The stamp precedes the vector in the column list, so it binds first. `?? null` is the
      // fail-safe: an embedding that (against its declared shape) carries no version stamps
      // NULL, and NULL is the value downstream must treat as "re-embed, do not reuse".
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

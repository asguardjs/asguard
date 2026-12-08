import type { Pool } from "pg";
import type { AnchorFilter, AnchorRow, AnchorStore, Modality } from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";
import { assertUnitVector, fromPgVector, toPgVector } from "./serialize";

/**
 * The anchor corpus on `asguard_anchors`. Two invariants checked before any SQL: 768 dims (a
 * provider misconfiguration becomes a named error, not a raw pg message) and unit length
 * (pgvector scores an unnormalized vector wrongly, silently). `nearest` ignores `anchorFilter`.
 */

/** The embedding pin: this store accepts 768-dim vectors only. */
const ANCHOR_DIMS = 768;

const TABLE = (schema: string): string => `"${schema}".asguard_anchors`;

const upsertSql = (schema: string): string =>
  `INSERT INTO ${TABLE(schema)} (id, modality, cluster, utterance, embedding, corpus_version, model_version, pack_id, pack_version)
VALUES ($1,$2,$3,$4,$5::vector,$6,$7,$8,$9)
ON CONFLICT (id) DO UPDATE SET modality=$2, cluster=$3, utterance=$4, embedding=$5::vector, corpus_version=$6, model_version=$7, pack_id=$8, pack_version=$9`;

const removeSql = (schema: string): string => `DELETE FROM ${TABLE(schema)} WHERE id = $1`;

/** `keepVersion` spares one version; NULL pack_version is NOT spared (`IS DISTINCT FROM`). */
const removeByPackSql = (schema: string): string =>
  `DELETE FROM ${TABLE(schema)} WHERE pack_id = $1`;
const removeByPackKeepSql = (schema: string): string =>
  `DELETE FROM ${TABLE(schema)} WHERE pack_id = $1 AND pack_version IS DISTINCT FROM $2`;

/** Shared by all three reads (with `embedding` as its text literal) so rows cannot drift. */
const ANCHOR_COLUMNS =
  "id, modality, cluster, utterance, embedding::text AS embedding, corpus_version, model_version, pack_id, pack_version";

/** The raw cosine search: every row, all modalities, no version predicates. */
const nearestSql = (schema: string): string =>
  `SELECT ${ANCHOR_COLUMNS}, 1 - (embedding <=> $1::vector) AS similarity
FROM ${TABLE(schema)} ORDER BY embedding <=> $1::vector LIMIT $2`;

/**
 * The zero-norm query's read: the same rows under a plain LIMIT, no `<=>` — pgvector scores
 * a zero operand NaN where the port pins 0, so similarity is attached client-side.
 */
const zeroQuerySql = (schema: string): string =>
  `SELECT ${ANCHOR_COLUMNS} FROM ${TABLE(schema)} LIMIT $1`;

interface AnchorRecord {
  id: string;
  modality: string;
  cluster: string;
  utterance: string;
  embedding: string;
  corpus_version: string;
  model_version: string;
  pack_id: string | null;
  pack_version: string | null;
}

type NearestRecord = AnchorRecord & { similarity: number };

/**
 * The QUERY-side zero probe (`nearest` has no guard layer — it scores zero at the port's 0,
 * where `upsert`'s unit guard would reject it). A NaN sum is not `=== 0`, so non-finite
 * components still reach the server's own complaint.
 */
function isZeroVector(vector: Float32Array): boolean {
  let sumOfSquares = 0;
  for (let i = 0; i < vector.length; i++) sumOfSquares += vector[i] * vector[i];
  return sumOfSquares === 0;
}

/**
 * The one row-mapping both reads share: snake_case columns to the port's `AnchorRow`, the
 * embedding text parsed back into a `Float32Array`, NULL provenance to absent fields — the
 * consumer-local shape `removeByPack`'s sweeps rely on.
 */
function toAnchorRow(record: AnchorRecord): AnchorRow {
  return {
    id: record.id,
    cluster: record.cluster,
    utterance: record.utterance,
    vector: fromPgVector(record.embedding),
    corpusVersion: record.corpus_version,
    modelVersion: record.model_version,
    modality: record.modality as Modality,
    // NULL provenance loads back absent — consumer-local rows stay out of pack sweeps
    packId: record.pack_id ?? undefined,
    packVersion: record.pack_version ?? undefined,
  };
}

/** Filter VALUES ride as parameters — nothing a caller configured reaches the statement text. */
function buildLoad(
  schema: string,
  filter?: AnchorFilter,
): { sql: string; filterParams: string[] } {
  const predicates = ["modality = $1"];
  const filterParams: string[] = [];
  for (const [column, value] of [
    ["model_version", filter?.modelVersion],
    ["corpus_version", filter?.corpusVersion],
  ] as const) {
    if (value === undefined) continue;
    filterParams.push(value);
    predicates.push(`${column} = $${filterParams.length + 1}`);
  }
  return {
    sql: `SELECT ${ANCHOR_COLUMNS}
FROM ${TABLE(schema)} WHERE ${predicates.join(" AND ")}`,
    filterParams,
  };
}

/** Store-path pool errors → `PG_UNREACHABLE`, original message, original error as `cause`. */
function wrapPgError(err: unknown): AsguardPgError {
  const failure = new AsguardPgError(
    "PG_UNREACHABLE",
    err instanceof Error ? err.message : String(err),
  );
  failure.cause = err;
  return failure;
}

export interface PgAnchorStoreOpts {
  /** Narrows every `load` to the corpus/model versions the consumer's legs expect. */
  anchorFilter?: AnchorFilter;
  /** The schema `asguard_anchors` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/** Sync to build (the pool arrives pre-provisioned), async to use. Parameterized queries only. */
export function createPgAnchorStore(pool: Pool, opts: PgAnchorStoreOpts = {}): AnchorStore {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  let mints = 0; // per-instance counter; only id-less upserts advance it
  const { sql: LOAD_SQL, filterParams } = buildLoad(schema, opts.anchorFilter);
  const UPSERT_SQL = upsertSql(schema);
  const REMOVE_SQL = removeSql(schema);
  const REMOVE_BY_PACK_SQL = removeByPackSql(schema);
  const REMOVE_BY_PACK_KEEP_SQL = removeByPackKeepSql(schema);
  const NEAREST_SQL = nearestSql(schema);
  const ZERO_QUERY_SQL = zeroQuerySql(schema);

  return {
    async load(modality: Modality): Promise<AnchorRow[]> {
      try {
        const result = await pool.query<AnchorRecord>(LOAD_SQL, [modality, ...filterParams]);
        return result.rows.map(toAnchorRow);
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async upsert(row: Omit<AnchorRow, "id"> & { id?: string }): Promise<AnchorRow> {
      // Both guards throw before the pool is touched — a bad vector is a named error, not a pg error.
      if (row.vector.length !== ANCHOR_DIMS) {
        throw new AsguardPgError(
          "DIMENSION_MISMATCH",
          `anchor (modelVersion ${row.modelVersion}) is ${row.vector.length}-dim — ` +
            `this store is pinned to ${ANCHOR_DIMS}-dim embeddings`,
        );
      }
      assertUnitVector(row.vector);

      const id = row.id ?? `anchor-${++mints}`;
      try {
        await pool.query(UPSERT_SQL, [
          id,
          row.modality,
          row.cluster,
          row.utterance,
          toPgVector(row.vector),
          row.corpusVersion,
          row.modelVersion,
          // DO UPDATE SET writes these too — a local upsert landed on a pack id clears the stamp
          row.packId ?? null,
          row.packVersion ?? null,
        ]);
      } catch (err) {
        throw wrapPgError(err);
      }
      // The INPUT row under its id — never a DB-minted value — so the caller keeps what it stored.
      return { ...row, id };
    },

    async remove(id: string): Promise<void> {
      try {
        await pool.query(REMOVE_SQL, [id]);
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    /**
     * The demote flow's raw look-alike hunt (`<=>` is cosine distance, `1 - d` the port's
     * similarity): no modality or `anchorFilter` predicate — either would hide the
     * look-alikes — and a zero-norm query short-circuits pre-SQL to a plain LIMIT at 0.
     */
    async nearest(
      vector: Float32Array,
      opts?: { limit?: number },
    ): Promise<Array<AnchorRow & { similarity: number }>> {
      const limit = opts?.limit ?? 5;
      try {
        if (isZeroVector(vector)) {
          const result = await pool.query<AnchorRecord>(ZERO_QUERY_SQL, [limit]);
          return result.rows.map((record) => ({ ...toAnchorRow(record), similarity: 0 }));
        }
        const result = await pool.query<NearestRecord>(NEAREST_SQL, [toPgVector(vector), limit]);
        return result.rows.map((record) => ({ ...toAnchorRow(record), similarity: record.similarity }));
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    /**
     * `pack_id = $1` never reaches a NULL pack_id, so consumer-local rows are structurally
     * out of every sweep; `IS DISTINCT FROM` spares only the named version, so version-less
     * rows go with the old ones and a versioned re-seed leaves no strays.
     */
    async removeByPack(packId: string, opts?: { keepVersion?: string }): Promise<void> {
      const keepVersion = opts?.keepVersion;
      try {
        if (keepVersion === undefined) {
          await pool.query(REMOVE_BY_PACK_SQL, [packId]);
        } else {
          await pool.query(REMOVE_BY_PACK_KEEP_SQL, [packId, keepVersion]);
        }
      } catch (err) {
        throw wrapPgError(err);
      }
    },
  };
}

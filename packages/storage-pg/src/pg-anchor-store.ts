import type { Pool } from "pg";
import type { AnchorFilter, AnchorRow, AnchorStore, Modality } from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";
import { assertUnitVector, fromPgVector, toPgVector } from "./serialize";

/**
 * The anchor corpus, on `asguard_anchors` under the configured schema. Two invariants are
 * checked BEFORE any SQL — the embedding pin (768 dims, the `vector(768)` column would
 * reject anything else anyway, but the guard is what turns a provider misconfiguration into
 * a named, actionable error instead of a raw pg message) and unit length (pgvector scores
 * an unnormalized vector wrongly, silently). Semantics mirror core's memory reference:
 * `upsert` dedupes by id and hands back the INPUT row under its id — a caller-minted id is
 * kept as-is, an id-less upsert mints `anchor-N` from a counter that only synthesized mints
 * advance — and `load` narrows by modality plus whatever keys the configured `anchorFilter`
 * sets, applied in SQL so a narrowed store never even reads the rows it must not return.
 * `nearest` is the one read that no filter reaches: the raw cosine search over every row
 * the table holds, the port's look-alike hunt for the demote flow.
 *
 * Pack provenance (`pack_id`/`pack_version`, NULL for a consumer-local row) rides the same
 * statement as everything else: the `DO UPDATE SET` overwrites both columns, so a local
 * upsert landed on a pack id clears the provenance — last write wins — and `removeByPack`
 * sweeps strictly by `pack_id`, so a row without one is structurally out of every sweep.
 */

/** The embedding pin: this store accepts 768-dim vectors only. */
const ANCHOR_DIMS = 768;

/** `"schema".asguard_anchors` — every statement below is qualified by the store's schema. */
const TABLE = (schema: string): string => `"${schema}".asguard_anchors`;

const upsertSql = (schema: string): string =>
  `INSERT INTO ${TABLE(schema)} (id, modality, cluster, utterance, embedding, corpus_version, model_version, pack_id, pack_version)
VALUES ($1,$2,$3,$4,$5::vector,$6,$7,$8,$9)
ON CONFLICT (id) DO UPDATE SET modality=$2, cluster=$3, utterance=$4, embedding=$5::vector, corpus_version=$6, model_version=$7, pack_id=$8, pack_version=$9`;

const removeSql = (schema: string): string => `DELETE FROM ${TABLE(schema)} WHERE id = $1`;

/** `keepVersion` spares exactly one version, NULL included in the sweep — see `removeByPack`. */
const removeByPackSql = (schema: string): string =>
  `DELETE FROM ${TABLE(schema)} WHERE pack_id = $1`;
const removeByPackKeepSql = (schema: string): string =>
  `DELETE FROM ${TABLE(schema)} WHERE pack_id = $1 AND pack_version IS DISTINCT FROM $2`;

/** The raw cosine search: every row, all modalities, no version predicates — see `nearest`. */
const nearestSql = (schema: string): string =>
  `SELECT id, modality, cluster, utterance, embedding::text AS embedding, corpus_version, model_version, pack_id, pack_version, 1 - (embedding <=> $1::vector) AS similarity
FROM ${TABLE(schema)} ORDER BY embedding <=> $1::vector LIMIT $2`;

/** The anchor columns as pg hands them back; `embedding` is read as its text literal. */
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

/** A `nearest` row is an anchor row plus the similarity pg scored it at. */
type NearestRecord = AnchorRecord & { similarity: number };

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
    // NULL provenance loads back as an absent field — the consumer-local shape
    packId: record.pack_id ?? undefined,
    packVersion: record.pack_version ?? undefined,
  };
}

/**
 * The load statement, built once per store from the configured filter: modality is always
 * the first predicate (and `$1`), and each filter key the caller set becomes one more
 * parameterized clause. Filter VALUES ride as parameters like everything else — nothing a
 * caller configured is ever interpolated into the statement text.
 */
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
    sql: `SELECT id, modality, cluster, utterance, embedding::text AS embedding, corpus_version, model_version, pack_id, pack_version
FROM ${TABLE(schema)} WHERE ${predicates.join(" AND ")}`,
    filterParams,
  };
}

/**
 * Store-path pool errors arrive as one thing: `PG_UNREACHABLE`, the original message, the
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

/** Options for the pg anchor store. Absent `anchorFilter` → every modality row loads. */
export interface PgAnchorStoreOpts {
  /** Narrows every `load` to the corpus/model versions the consumer's legs expect. */
  anchorFilter?: AnchorFilter;
  /** The schema `asguard_anchors` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/**
 * The pg `AnchorStore`: sync to build (the pool arrives pre-provisioned — the factory and
 * the test harness run the DDL), async to use. Parameterized queries only, every statement.
 */
export function createPgAnchorStore(pool: Pool, opts: PgAnchorStoreOpts = {}): AnchorStore {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  let mints = 0; // synthesized-id counter: per store instance, only id-less upserts advance it
  const { sql: LOAD_SQL, filterParams } = buildLoad(schema, opts.anchorFilter);
  const UPSERT_SQL = upsertSql(schema);
  const REMOVE_SQL = removeSql(schema);
  const REMOVE_BY_PACK_SQL = removeByPackSql(schema);
  const REMOVE_BY_PACK_KEEP_SQL = removeByPackKeepSql(schema);
  const NEAREST_SQL = nearestSql(schema);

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
      // Guards first — both throw before the pool is touched, so a misconfigured vector is
      // never a pg error and never a half-written row.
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
          // undefined provenance stores as NULL, and the DO UPDATE SET above writes these
          // two columns too — a local upsert landed on a pack id clears the stamp
          row.packId ?? null,
          row.packVersion ?? null,
        ]);
      } catch (err) {
        throw wrapPgError(err);
      }
      // The INPUT row under its id — never a DB-minted value — so an in-flight consumer
      // keeps exactly what it asked to store, id included (reference parity with memory).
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
     * The suspect search behind the demote flow, in one statement: pgvector's own cosine
     * operator — `<=>` is cosine DISTANCE, so `1 - distance` is the similarity the port
     * promises — ordered nearest-first and truncated by `LIMIT`. The search is RAW, exactly
     * like the memory reference: no modality predicate and none of the `anchorFilter`'s
     * version clauses, because the filter narrows `load` to the corpus the embed leg scores
     * against while the operator here is hunting look-alikes of ONE verdict's embedding — a
     * predicate on the search would hide the very look-alikes it exists to find. No ANN index
     * sits under it either: the corpus is hundreds of rows, so a sequential scan is both
     * correct and cheap, and an `ivfflat` index is the lever if a corpus ever outgrows that.
     *
     * `limit` is a non-negative row count (default 5, the port's); ties carry no defined
     * order. pgvector stores float4, so a similarity arrives within float tolerance of the
     * memory reference's float64 cosine — the contract suite pins the parity at 5 decimals.
     * A wrong-dims query vector skips the guard layer and surfaces as the server's dimension
     * complaint wrapped as `PG_UNREACHABLE` (original error as `cause`), the same way every
     * statement-level failure here does.
     */
    async nearest(
      vector: Float32Array,
      opts?: { limit?: number },
    ): Promise<Array<AnchorRow & { similarity: number }>> {
      const limit = opts?.limit ?? 5;
      try {
        const result = await pool.query<NearestRecord>(NEAREST_SQL, [toPgVector(vector), limit]);
        return result.rows.map((record) => ({ ...toAnchorRow(record), similarity: record.similarity }));
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    /**
     * The pack sweep, in one statement: `pack_id = $1` reaches only rows that name the
     * pack, so a consumer-local row (NULL `pack_id`) is unreachable by construction. With
     * `keepVersion` the spare is `pack_version IS DISTINCT FROM $2` — NULL is never equal
     * to a kept version, so the pack's version-less rows go with its older ones and a
     * versioned re-seed leaves no strays behind.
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

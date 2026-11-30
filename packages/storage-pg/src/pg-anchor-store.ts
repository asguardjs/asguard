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
 */

/** The embedding pin: this store accepts 768-dim vectors only. */
const ANCHOR_DIMS = 768;

/** `"schema".asguard_anchors` — every statement below is qualified by the store's schema. */
const TABLE = (schema: string): string => `"${schema}".asguard_anchors`;

const upsertSql = (schema: string): string =>
  `INSERT INTO ${TABLE(schema)} (id, modality, cluster, utterance, embedding, corpus_version, model_version)
VALUES ($1,$2,$3,$4,$5::vector,$6,$7)
ON CONFLICT (id) DO UPDATE SET modality=$2, cluster=$3, utterance=$4, embedding=$5::vector, corpus_version=$6, model_version=$7`;

const removeSql = (schema: string): string => `DELETE FROM ${TABLE(schema)} WHERE id = $1`;

/** The anchor columns as pg hands them back; `embedding` is read as its text literal. */
interface AnchorRecord {
  id: string;
  modality: string;
  cluster: string;
  utterance: string;
  embedding: string;
  corpus_version: string;
  model_version: string;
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
    sql: `SELECT id, modality, cluster, utterance, embedding::text AS embedding, corpus_version, model_version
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

  return {
    async load(modality: Modality): Promise<AnchorRow[]> {
      try {
        const result = await pool.query<AnchorRecord>(LOAD_SQL, [modality, ...filterParams]);
        return result.rows.map((record) => ({
          id: record.id,
          cluster: record.cluster,
          utterance: record.utterance,
          vector: fromPgVector(record.embedding),
          corpusVersion: record.corpus_version,
          modelVersion: record.model_version,
          modality: record.modality as Modality,
        }));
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
  };
}

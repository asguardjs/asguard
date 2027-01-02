import type { Pool } from "pg";
import type { StoredBands, ThresholdStore } from "@asguardjs/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";

/**
 * The per-agent judge bands, on `asguard_thresholds` under the configured schema — the LLM
 * pair of the config's `llmAllow`/`llmBlock`, laid over the globals by the orchestrator.
 * `resolve` carries NO fallback (unlike the mode store's `defaultMode`): no row means
 * `undefined`, and the config globals band the check, because a band is an override on top of
 * a value the caller already configured — there is no default band to hide in the store.
 * `peek` is the operator surface beside it: the stored row with its persisted `updated_at`, or
 * nothing — what an admin screen needs to show that an agent's bands are pinned, and when they
 * last changed. `list` is the listing beside THAT: every row with its agent, agents ordered — the
 * registry-blind read, so an override whose agent left the registry stays discoverable. `remove`
 * DELETES the row: an un-pinned agent reads as never-pinned, not as a tombstone, so the same
 * agent is settable again afterwards.
 */

/** `"schema".asguard_thresholds` — every statement below is qualified by the store's schema. */
const TABLE = (schema: string): string => `"${schema}".asguard_thresholds`;

const resolveSql = (schema: string): string =>
  `SELECT llm_allow, llm_block FROM ${TABLE(schema)} WHERE agent = $1`;

const peekSql = (schema: string): string =>
  `SELECT llm_allow, llm_block, updated_at FROM ${TABLE(schema)} WHERE agent = $1`;

const listSql = (schema: string): string =>
  `SELECT agent, llm_allow, llm_block, updated_at FROM ${TABLE(schema)} ORDER BY agent`;

const setSql = (schema: string): string =>
  `INSERT INTO ${TABLE(schema)} (agent, llm_allow, llm_block, updated_at)
VALUES ($1,$2,$3,now())
ON CONFLICT (agent) DO UPDATE SET llm_allow = $2, llm_block = $3, updated_at = now()`;

const removeSql = (schema: string): string =>
  `DELETE FROM ${TABLE(schema)} WHERE agent = $1`;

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

/** Options for the pg threshold store. */
export interface PgThresholdStoreOpts {
  /** The schema `asguard_thresholds` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/**
 * The pg `ThresholdStore`: sync to build (the pool arrives pre-provisioned — the factory and
 * the test harness run the DDL), async to use. Parameterized queries only, every statement.
 */
export function createPgThresholdStore(pool: Pool, opts: PgThresholdStoreOpts = {}): ThresholdStore {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  const RESOLVE_SQL = resolveSql(schema);
  const PEEK_SQL = peekSql(schema);
  const LIST_SQL = listSql(schema);
  const SET_SQL = setSql(schema);
  const REMOVE_SQL = removeSql(schema);
  return {
    async resolve(agent: string): Promise<StoredBands | undefined> {
      try {
        const result = await pool.query<{ llm_allow: number; llm_block: number }>(RESOLVE_SQL, [agent]);
        const row = result.rows[0];
        return row === undefined ? undefined : { llmAllow: row.llm_allow, llmBlock: row.llm_block };
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async peek(
      agent: string,
    ): Promise<{ llmAllow: number; llmBlock: number; updatedAt?: Date } | undefined> {
      try {
        const result = await pool.query<{
          llm_allow: number;
          llm_block: number;
          updated_at: Date;
        }>(PEEK_SQL, [agent]);
        const row = result.rows[0];
        return row === undefined
          ? undefined
          : { llmAllow: row.llm_allow, llmBlock: row.llm_block, updatedAt: row.updated_at };
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async list(): Promise<Array<StoredBands & { agent: string; updatedAt?: Date }>> {
      try {
        // the whole table, agents ordered — a full read is fine here: the table holds one row
        // per pinned agent, and this is the operator surface, not the check path
        const result = await pool.query<{
          agent: string;
          llm_allow: number;
          llm_block: number;
          updated_at: Date;
        }>(LIST_SQL);
        return result.rows.map((row) => ({
          agent: row.agent,
          llmAllow: row.llm_allow,
          llmBlock: row.llm_block,
          updatedAt: row.updated_at,
        }));
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async set(agent: string, bands: StoredBands): Promise<void> {
      try {
        await pool.query(SET_SQL, [agent, bands.llmAllow, bands.llmBlock]);
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async remove(agent: string): Promise<void> {
      try {
        // An unknown agent matches nothing: the DELETE deletes zero rows and resolves —
        // "never pinned" is not an error.
        await pool.query(REMOVE_SQL, [agent]);
      } catch (err) {
        throw wrapPgError(err);
      }
    },
  };
}

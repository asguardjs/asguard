import type { Pool } from "pg";
import type { FailMode, FailModeStore } from "@asguardjs/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";

/**
 * The per-agent fail-mode switch, on `asguard_fail_modes` under the configured schema.
 *
 * No row means `"open"` — the fallback lives in the read path, never in a row, so the default is
 * a decision the operator can change without touching the table. That matters more here than for
 * mode: fail-open is the design constant, and a deployment that never touches this table gets the
 * behaviour it had before the switch existed.
 *
 * `peek` is the raw read beside it — the stored row with its `updated_at`, or nothing — which is
 * what an operator surface needs to show whether an agent was ever pinned, and when.
 */

/** `"schema".asguard_fail_modes` — every statement below is qualified by the store's schema. */
const TABLE = (schema: string): string => `"${schema}".asguard_fail_modes`;

const resolveSql = (schema: string): string =>
  `SELECT mode FROM ${TABLE(schema)} WHERE agent = $1`;

const peekSql = (schema: string): string =>
  `SELECT mode, updated_at FROM ${TABLE(schema)} WHERE agent = $1`;

const setSql = (schema: string): string =>
  `INSERT INTO ${TABLE(schema)} (agent, mode, updated_at)
VALUES ($1,$2,now())
ON CONFLICT (agent) DO UPDATE SET mode = $2, updated_at = now()`;

/**
 * Store-path pool errors arrive as one thing: `PG_UNREACHABLE`, the original message, the
 * original error preserved as `cause`. A CHECK violation is not a transport failure, but it is
 * not a new code either — the taxonomy stays closed and the real pg error rides in `cause`.
 */
function wrapPgError(err: unknown): AsguardPgError {
  const failure = new AsguardPgError(
    "PG_UNREACHABLE",
    err instanceof Error ? err.message : String(err),
  );
  failure.cause = err;
  return failure;
}

/** The schema `asguard_fail_modes` lives under. Absent → the default `"asguard"`. */
export interface PgFailModeStoreOpts {
  schema?: string;
}

/**
 * The pg `FailModeStore`: sync to build (the pool arrives pre-provisioned — the factory and the
 * test harness run the DDL), async to use. Parameterized queries only, every statement.
 */
export function createPgFailModeStore(pool: Pool, opts: PgFailModeStoreOpts = {}): FailModeStore {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  const RESOLVE_SQL = resolveSql(schema);
  const PEEK_SQL = peekSql(schema);
  const SET_SQL = setSql(schema);
  return {
    async resolve(agent: string): Promise<FailMode> {
      try {
        const result = await pool.query(RESOLVE_SQL, [agent]);
        return result.rows[0]?.mode ?? "open";
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async peek(agent: string): Promise<{ mode: FailMode; updatedAt?: Date } | undefined> {
      try {
        const result = await pool.query<{ mode: FailMode; updated_at: Date }>(PEEK_SQL, [agent]);
        const row = result.rows[0];
        return row === undefined ? undefined : { mode: row.mode, updatedAt: row.updated_at };
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async set(agent: string, mode: FailMode): Promise<void> {
      try {
        await pool.query(SET_SQL, [agent, mode]);
      } catch (err) {
        throw wrapPgError(err);
      }
    },
  };
}

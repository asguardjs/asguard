import type { Pool } from "pg";
import type { GuardMode, ModeStore } from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";

/**
 * The per-agent mode overrides, on `asguard_agent_modes` under the configured schema.
 * Unknown agents resolve to the configured `defaultMode` (core's frozen "shadow" ship-state
 * when none is given) — the fallback lives in the read path, never in a row, so a default
 * is a decision the operator can change without touching the table.
 * `peek` is the raw read beside it: the stored row with its `updated_at`, or nothing —
 * what an operator surface needs to show whether an agent was ever pinned, and when.
 */

/** `"schema".asguard_agent_modes` — every statement below is qualified by the store's schema. */
const TABLE = (schema: string): string => `"${schema}".asguard_agent_modes`;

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

/** Options for the pg mode store. Absent `defaultMode` → core's "shadow" ship-state. */
export interface PgModeStoreOpts {
  defaultMode?: GuardMode;
  /** The schema `asguard_agent_modes` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/**
 * The pg `ModeStore`: sync to build (the pool arrives pre-provisioned — the factory and the
 * test harness run the DDL), async to use. Parameterized queries only, every statement.
 */
export function createPgModeStore(pool: Pool, opts: PgModeStoreOpts = {}): ModeStore {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  const RESOLVE_SQL = resolveSql(schema);
  const SET_SQL = setSql(schema);
  const PEEK_SQL = peekSql(schema);
  return {
    async resolve(agent: string): Promise<GuardMode> {
      try {
        const result = await pool.query(RESOLVE_SQL, [agent]);
        return result.rows[0]?.mode ?? opts.defaultMode ?? "shadow";
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async peek(agent: string): Promise<{ mode: GuardMode; updatedAt?: Date } | undefined> {
      try {
        const result = await pool.query<{ mode: GuardMode; updated_at: Date }>(PEEK_SQL, [agent]);
        const row = result.rows[0];
        return row === undefined ? undefined : { mode: row.mode, updatedAt: row.updated_at };
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async set(agent: string, mode: GuardMode): Promise<void> {
      try {
        await pool.query(SET_SQL, [agent, mode]);
      } catch (err) {
        throw wrapPgError(err);
      }
    },
  };
}

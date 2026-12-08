import type { Pool } from "pg";
import type { DriftStore } from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";

/**
 * Drift streaks and block windows; a window is live only while `blocked_until > now()`.
 * `unblock` DELETES the row — window and streak — because the design persists the streak
 * across a block: expiry alone would leave it behind and the next redirect would re-block.
 */

const TABLE = (schema: string): string => `"${schema}".asguard_drift`;

const getStreakSql = (schema: string): string =>
  `SELECT streak FROM ${TABLE(schema)} WHERE identity_key = $1`;

const setStreakSql = (schema: string): string =>
  `INSERT INTO ${TABLE(schema)} (identity_key, streak, updated_at)
VALUES ($1,$2,now())
ON CONFLICT (identity_key) DO UPDATE SET streak = $2, updated_at = now()`;

const isBlockedSql = (schema: string): string =>
  `SELECT blocked_until > now() AS blocked FROM ${TABLE(schema)} WHERE identity_key = $1`;

const blockSql = (schema: string): string =>
  `INSERT INTO ${TABLE(schema)} (identity_key, blocked_until, updated_at)
VALUES ($1,$2,now())
ON CONFLICT (identity_key) DO UPDATE SET blocked_until = $2, updated_at = now()`;

const unblockSql = (schema: string): string =>
  `DELETE FROM ${TABLE(schema)} WHERE identity_key = $1`;

const listSql = (schema: string): string =>
  `SELECT identity_key, streak, blocked_until FROM ${TABLE(schema)}`;

/** Store-path pool errors → `PG_UNREACHABLE`, original message, original error as `cause`. */
function wrapPgError(err: unknown): AsguardPgError {
  const failure = new AsguardPgError(
    "PG_UNREACHABLE",
    err instanceof Error ? err.message : String(err),
  );
  failure.cause = err;
  return failure;
}

export interface PgDriftStoreOpts {
  /** The schema `asguard_drift` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/** Sync to build (the pool arrives pre-provisioned), async to use. Parameterized queries only. */
export function createPgDriftStore(pool: Pool, opts: PgDriftStoreOpts = {}): DriftStore {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  const GET_STREAK_SQL = getStreakSql(schema);
  const SET_STREAK_SQL = setStreakSql(schema);
  const IS_BLOCKED_SQL = isBlockedSql(schema);
  const BLOCK_SQL = blockSql(schema);
  const UNBLOCK_SQL = unblockSql(schema);
  const LIST_SQL = listSql(schema);
  return {
    async isBlocked(identityKey: string): Promise<boolean> {
      try {
        const result = await pool.query(IS_BLOCKED_SQL, [identityKey]);
        return result.rows[0]?.blocked ?? false;
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async getStreak(identityKey: string): Promise<number> {
      try {
        const result = await pool.query(GET_STREAK_SQL, [identityKey]);
        return result.rows[0]?.streak ?? 0;
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async setStreak(identityKey: string, streak: number): Promise<void> {
      try {
        await pool.query(SET_STREAK_SQL, [identityKey, streak]);
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async block(identityKey: string, until: Date): Promise<void> {
      try {
        await pool.query(BLOCK_SQL, [identityKey, until]);
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async unblock(identityKey: string): Promise<void> {
      try {
        await pool.query(UNBLOCK_SQL, [identityKey]);
      } catch (err) {
        throw wrapPgError(err);
      }
    },

    async listBlocked(): Promise<Array<{ identityKey: string; streak: number; blockedUntil?: Date }>> {
      try {
        // `streak` is NOT NULL DEFAULT 0, so a block-only row answers 0 — the memory
        // reference's `?? 0`.
        const result = await pool.query<{
          identity_key: string;
          streak: number;
          blocked_until: Date | null;
        }>(LIST_SQL);
        return result.rows.map((row) => {
          const entry: { identityKey: string; streak: number; blockedUntil?: Date } = {
            identityKey: row.identity_key,
            streak: row.streak,
          };
          if (row.blocked_until !== null) entry.blockedUntil = row.blocked_until;
          return entry;
        });
      } catch (err) {
        throw wrapPgError(err);
      }
    },
  };
}

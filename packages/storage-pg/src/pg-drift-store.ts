import type { Pool } from "pg";
import type { DriftStore } from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";

/**
 * Per-identity drift streaks and block windows, on `asguard_drift` under the configured
 * schema. A window is live only while `now` is strictly before its deadline
 * (`blocked_until > now()`), the same comparison core's memory reference pins — so a spent
 * window handed to `block` replaces the live one and reads as unblocked, exactly as the
 * contract case demands.
 *
 * `unblock` is the operator's reset for a drift block, and it DELETES the row — window and
 * streak both — because the design letter persists the streak across a block: expiry alone
 * would leave it behind and the next redirect would re-block immediately. A reset identity
 * reads as never-blocked; an unknown key deletes nothing and throws nothing.
 *
 * `listBlocked` is the raw read beside it: every stored row, streaks included — a row
 * exists once a streak is set, blocked or not, so an operator sees who is accumulating
 * toward a block as well as who is under one. A row carrying no window omits `blockedUntil`
 * (key absent, not null), the same absence convention `peek` uses for `updatedAt`; the scan
 * carries no ORDER BY because the port leaves the order unspecified — a caller that needs
 * order sorts client-side.
 */

/** `"schema".asguard_drift` — every statement below is qualified by the store's schema. */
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

/** Options for the pg drift store. */
export interface PgDriftStoreOpts {
  /** The schema `asguard_drift` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/**
 * The pg `DriftStore`: sync to build (the pool arrives pre-provisioned — the factory and the
 * test harness run the DDL), async to use. Parameterized queries only, every statement.
 */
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
        // `streak` is read bare: the column is NOT NULL DEFAULT 0, so a block-only row — a
        // window no `setStreak` ever accompanied — already answers 0 here, exactly the value
        // the memory reference synthesizes with `?? 0`.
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

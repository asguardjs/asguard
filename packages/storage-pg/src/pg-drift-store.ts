import type { Pool } from "pg";
import type { DriftStore } from "@triptip-org/asguard-core";
import { AsguardPgError } from "./error";

/**
 * Per-identity drift streaks and block windows, on `asguard_drift`. A window is live only
 * while `now` is strictly before its deadline (`blocked_until > now()`), the same comparison
 * core's memory reference pins — so a spent window handed to `block` replaces the live one
 * and reads as unblocked, exactly as the contract case demands.
 */

const GET_STREAK_SQL = "SELECT streak FROM asguard_drift WHERE identity_key = $1";

const SET_STREAK_SQL = `INSERT INTO asguard_drift (identity_key, streak, updated_at)
VALUES ($1,$2,now())
ON CONFLICT (identity_key) DO UPDATE SET streak = $2, updated_at = now()`;

const IS_BLOCKED_SQL =
  "SELECT blocked_until > now() AS blocked FROM asguard_drift WHERE identity_key = $1";

const BLOCK_SQL = `INSERT INTO asguard_drift (identity_key, blocked_until, updated_at)
VALUES ($1,$2,now())
ON CONFLICT (identity_key) DO UPDATE SET blocked_until = $2, updated_at = now()`;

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

/**
 * The pg `DriftStore`: sync to build (the pool arrives pre-provisioned — the factory and the
 * test harness run the DDL), async to use. Parameterized queries only, every statement.
 */
export function createPgDriftStore(pool: Pool): DriftStore {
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
  };
}

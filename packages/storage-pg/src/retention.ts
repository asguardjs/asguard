import type { Pool } from "pg";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";

/**
 * The verdicts ledger is telemetry, and telemetry has a lifetime. This is the job that
 * enforces it: one DELETE, parameterized by the window, counting what it removed via
 * RETURNING. It is exposed standalone (the consumer schedules it — a cron tick, a k8s
 * CronJob, whatever owns time in the deployment) and the factory's `runRetention` method
 * delegates here, so both entry points are the same statement.
 *
 * The window rides as `$1` through `make_interval(days => $1::int)` — the only string
 * interpolation in the statement is the table's own schema-qualified name, never caller
 * data. The comparison is strictly `<`: a row exactly `verdictsDays` old is inside the
 * window and survives, so a daily job at the default 30 days leaves each verdict a full
 * thirtieth day.
 *
 * Because the comparison is strictly `<` against `now() - window`, the window is also the
 * one place a caller-input typo becomes irreversible data loss: a negative value flips the
 * comparison into `ts < now() + |days|` and matches every row in the ledger, forever. The
 * window is therefore validated in the caller's process before the statement is built and
 * before any connection is opened — a rejected window is a plain `Error`, not an
 * `AsguardPgError`, because it never reached Postgres (the five-code taxonomy describes
 * transport failures, and this is not one). The schema name gets the same treatment: it is
 * interpolated into the statement, so a name that is not a plain identifier is refused
 * pre-pool by the same guard the factory runs at construction.
 */

/** The ledger's default lifetime when no window arrives. */
const DEFAULT_VERDICTS_DAYS = 30;

const deleteSql = (schema: string): string =>
  `DELETE FROM "${schema}".asguard_verdicts WHERE ts < now() - make_interval(days => $1::int) RETURNING 1`;

/**
 * Refuse a window that cannot be a sane retention window. Non-integers would die inside pg
 * as an `integer` cast error and arrive mislabeled as `PG_UNREACHABLE`; anything below one
 * day either deletes the whole ledger (`0`, `-1`, …) or is a typo. Thrown before the pool is
 * touched, so the caller learns the argument was wrong without a round trip — and without
 * the DELETE having run.
 */
function assertWindow(days: number): void {
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(
      `runRetention: verdictsDays must be a positive integer number of days (minimum window 1 day) — received ${String(days)}`,
    );
  }
}

/**
 * Retention-path pool errors arrive as one thing: `PG_UNREACHABLE`, the original message, the
 * original error preserved as `cause` — the same contract every other store path in this
 * package holds. The constructor takes no options bag, so `cause` is attached by hand — the
 * `AsguardPgError` class stays 15 duplicated lines by design.
 */
function wrapPgError(err: unknown): AsguardPgError {
  const failure = new AsguardPgError(
    "PG_UNREACHABLE",
    err instanceof Error ? err.message : String(err),
  );
  failure.cause = err;
  return failure;
}

/** Options for the retention job: the window, and the schema the ledger lives under. */
export interface RetentionOpts {
  /** Days a verdict stays. Must be a positive integer (minimum window 1 day); default 30. */
  verdictsDays?: number;
  /** The schema `asguard_verdicts` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/**
 * Delete verdicts older than the window (default 30 days) and report how many went. The count
 * is `rows.length` off `RETURNING 1` — the rows themselves carry no information worth
 * shipping back, only their number. The window and the schema are both validated before the
 * pool is touched (above); the defaults pass their own guards, so the no-opts call needs no
 * special case.
 */
export async function runRetention(
  pool: Pool,
  opts?: RetentionOpts,
): Promise<{ deleted: number }> {
  const days = opts?.verdictsDays ?? DEFAULT_VERDICTS_DAYS;
  assertWindow(days);
  const schema = opts?.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  try {
    const result = await pool.query(deleteSql(schema), [days]);
    return { deleted: result.rows.length };
  } catch (err) {
    throw wrapPgError(err);
  }
}

import type { Pool } from "pg";
import { AsguardPgError } from "./error";

/**
 * The verdicts ledger is telemetry, and telemetry has a lifetime. This is the job that
 * enforces it: one DELETE, parameterized by the window, counting what it removed via
 * RETURNING. It is exposed standalone (the consumer schedules it — a cron tick, a k8s
 * CronJob, whatever owns time in the deployment) and the factory's `runRetention` method
 * delegates here, so both entry points are the same statement.
 *
 * The window rides as `$1` through `make_interval(days => $1::int)` — the only string
 * interpolation in the statement is the table's own frozen name, never caller data. The
 * comparison is strictly `<`: a row exactly `verdictsDays` old is inside the window and
 * survives, so a daily job at the default 30 days leaves each verdict a full thirtieth day.
 */

/** The ledger's default lifetime when no window arrives. */
const DEFAULT_VERDICTS_DAYS = 30;

const DELETE_SQL =
  "DELETE FROM asguard_verdicts WHERE ts < now() - make_interval(days => $1::int) RETURNING 1";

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

/**
 * Delete verdicts older than the window (default 30 days) and report how many went. The count
 * is `rows.length` off `RETURNING 1` — the rows themselves carry no information worth
 * shipping back, only their number.
 */
export async function runRetention(
  pool: Pool,
  opts?: { verdictsDays?: number },
): Promise<{ deleted: number }> {
  const days = opts?.verdictsDays ?? DEFAULT_VERDICTS_DAYS;
  try {
    const result = await pool.query(DELETE_SQL, [days]);
    return { deleted: result.rows.length };
  } catch (err) {
    throw wrapPgError(err);
  }
}

import { Pool } from "pg";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";
import type { PgDeps } from "./create-pg-stores";

/**
 * The ledger's READ surface: the two functions a telemetry consumer calls to look back across
 * sessions — `ledgerStats` (the three operational buckets and the per-leg split) and
 * `recentVerdicts` (the newest-first feed). The write path is the sink and stays the sink;
 * nothing here inserts, updates, or deletes, and the table's DDL is untouched — every column
 * these statements name already exists in the frozen schema.
 *
 * Two rules the SQL is built around:
 *
 * **The buckets read the EFFECTIVE action** — `COALESCE(original_action, action)`, not the raw
 * column. In shadow (the ship state, and the posture dogfooding runs in) the orchestrator never
 * writes a deflection: a would-have-redirect lands as `action='allow'` with the original intent
 * preserved in `original_action`. Bucketing the literal column would therefore read a fully
 * shadow ledger as 100% allowed and leave `deflected` empty — exactly the lie that makes the
 * calibration view useless where it matters most. So `allowed` counts effective `'allow'`,
 * `deflected` counts effective `'redirect'` OR `'block'`, and `ambiguous` counts
 * `embed_band = 'ambiguous'` — a SUBSET measure that overlaps allowed/deflected by design
 * (an ambiguous row is a row of one of those buckets that also carried an ambiguous embedding),
 * never a third exclusive pile. The same effective action is what `recentVerdicts` reports,
 * with the raw `original_action` beside it so a caller can tell a rewritten deflection from a
 * literal one.
 *
 * **No raw text** — the SELECT column lists and the returned shapes carry identifiers,
 * enums, bands, and numbers only. There is no content column in the table (the column list is
 * pinned by the sink suite's DDL test) and no read here synthesizes one; these functions never
 * select `reason` either, because a scripted reason is still free text the summary does not need.
 *
 * Both statements are parameterized end to end — the only interpolation is the table's own
 * schema-qualified name, and the schema is guarded (`assertSchemaName`, a plain `Error`, before
 * any pool access — the caller-config convention the rest of the package holds) and the limit
 * likewise (a non-negative integer, for the same reason retention guards its window: an
 * unvalidated value would die inside pg and arrive mislabeled as `PG_UNREACHABLE`). Pool errors
 * surface as one thing — `PG_UNREACHABLE`, the original message, the original error as `cause`.
 */

/** The summary `ledgerStats` returns: the buckets plus the per-leg split of the same rows. */
export interface LedgerSummary {
  /** Every verdict in the ledger, all buckets included — `count(*)`, not a sum of the buckets. */
  total: number;
  /** Effective action `'allow'` — a shadow-rewritten deflection is NOT here, it is deflected. */
  allowed: number;
  /** Effective action `'redirect'` or `'block'` — shadow rows included, by their original intent. */
  deflected: number;
  /** `embed_band = 'ambiguous'` — overlaps `allowed`/`deflected`; never a third exclusive bucket. */
  ambiguous: number;
  /** Row count per `leg`, every leg that has written at least once. */
  byLeg: Record<string, number>;
}

/** One recent verdict, the feed `recentVerdicts` returns — ten fields, none of them raw text. */
export interface LedgerRow {
  /** When the verdict landed (`ts`, the column retention deletes by). */
  ts: Date;
  /** The agent the caller named on the check. */
  agent: string;
  /** The identity key the caller named on the check. */
  identityKey: string;
  /** The EFFECTIVE action — `COALESCE(original_action, action)`; a shadow row reports its original intent. */
  action: string;
  /** The pre-rewrite action, when shadow rewrote a deflection; NULL for a literal action. */
  originalAction: string | null;
  /** The leg that produced the verdict (`embed-text`, `decisions`, `drift`, `orchestrator`, …). */
  leg: string;
  /** True when the verdict allowed despite a signal that would have deflected. */
  flagged: boolean;
  /** The embedding leg's band, when an embedding produced one. */
  embedBand: string | null;
  /** The decisions leg's probability, when it ran. */
  decisionsP: number | null;
  /** The cascade's wall-clock cost for this verdict, rounded to whole milliseconds at write time. */
  latencyMs: number;
}

/**
 * The bucket aggregates — one statement, every bucket computed against the same rows. The
 * effective action is computed per aggregate; `ambiguous` reads the band column directly,
 * which is what makes it an overlap rather than a partition. (`byLeg` is its own statement
 * below, and `ledgerStats` documents what running two of them without a snapshot costs.)
 */
const statsSql = (schema: string): string => `
  SELECT
    (count(*))::int AS total,
    (count(*) FILTER (WHERE COALESCE(original_action, action) = 'allow'))::int AS allowed,
    (count(*) FILTER (WHERE COALESCE(original_action, action) IN ('redirect', 'block')))::int AS deflected,
    (count(*) FILTER (WHERE embed_band = 'ambiguous'))::int AS ambiguous
  FROM "${schema}".asguard_verdicts`;

/** One row per leg that has written — `GROUP BY leg`, so `byLeg` is exactly the ledger's legs. */
const byLegSql = (schema: string): string =>
  `SELECT leg, (count(*))::int AS n FROM "${schema}".asguard_verdicts GROUP BY leg ORDER BY leg`;

/**
 * The feed. The effective action is selected once, under the `action` alias the row shape
 * promises; `original_action` travels beside it as the shadow artifact it is. The column list
 * is the row shape, verbatim and in order — a column added here without a field on `LedgerRow`
 * (or vice versa) is a drift the row-shape test catches. Newest first by `ts`, with `id DESC`
 * (the monotonic identity PK) as the tiebreak, because same-transaction rows share a `now()`
 * and the feed's order must never depend on pg's whim.
 */
const recentSql = (schema: string): string => `
  SELECT ts, agent, identity_key, COALESCE(original_action, action) AS action, original_action,
         leg, flagged, embed_band, decisions_p, latency_ms
  FROM "${schema}".asguard_verdicts
  ORDER BY ts DESC, id DESC
  LIMIT $1`;

/** The feed's size when no limit arrives — the default the REPL's `/verdicts` renders. */
const DEFAULT_LIMIT = 10;

/**
 * Read-path pool errors arrive as one thing: `PG_UNREACHABLE`, the original message, the
 * original error preserved as `cause` — the same contract every other path in this package
 * holds. The constructor takes no options bag, so `cause` is attached by hand — the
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
 * Run one read on the deps' pool. An injected pool is used exactly as given and never ended —
 * the caller may share it (that is the factory's whole ownership rule). A connection string
 * means no pool exists yet, so one is built for the call and ended in `finally`: these are
 * one-shot reads, not a long-lived bundle, and a per-call pool is the only shape that leaves
 * nothing behind. Unlike the factory there is no `MISSING_CREDENTIALS` guard here — that code
 * is a boot-time contract and a read has no boot; a blank string fails at connect and surfaces
 * as `PG_UNREACHABLE` with pg's real message.
 */
async function withPool<T>(deps: PgDeps, run: (pool: Pool) => Promise<T>): Promise<T> {
  if ("pool" in deps) return run(deps.pool);
  const pool = new Pool({ connectionString: deps.connectionString, statement_timeout: 5000 });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

/** Refuse a limit that cannot be a row count — same rationale as retention's window guard. */
function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(
      `recentVerdicts: limit must be a non-negative integer — received ${String(limit)}`,
    );
  }
}

/** Options for `ledgerStats`: which schema's ledger to read. */
export interface LedgerStatsOpts {
  /** The schema `asguard_verdicts` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/** Options for `recentVerdicts`: which schema's ledger, and how many rows. */
export interface RecentVerdictsOpts extends LedgerStatsOpts {
  /** Rows to return, newest first. Must be a non-negative integer; default 10. */
  limit?: number;
}

/**
 * The ledger's bucket counts, in two round trips (the aggregates, then the per-leg split).
 * The buckets overlap by design — `total` is `count(*)`, `ambiguous` is a band measure inside
 * `allowed`/`deflected` — so an empty ledger reads as all zeros with an empty `byLeg`, and a
 * fully-shadow ledger reads `deflected` for every deflection the mode suppressed. The two
 * statements run back to back with no snapshot: a retention delete landing between them can
 * tear the view by a few rows. A telemetry summary tolerates that, and taking it costs every
 * caller a transaction it does not need.
 */
export async function ledgerStats(deps: PgDeps, opts: LedgerStatsOpts = {}): Promise<LedgerSummary> {
  // The guards precede the pool exactly as the factory orders them: the schema rides inside
  // the statement text, so a name that is not a plain identifier is refused in the caller's
  // process, before any connection is opened.
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  try {
    return await withPool(deps, async (pool) => {
      const counts = await pool.query<{
        total: number; allowed: number; deflected: number; ambiguous: number;
      }>(statsSql(schema));
      const legs = await pool.query<{ leg: string; n: number }>(byLegSql(schema));
      const byLeg: Record<string, number> = {};
      for (const row of legs.rows) byLeg[row.leg] = row.n;
      return { ...counts.rows[0]!, byLeg };
    });
  } catch (err) {
    throw wrapPgError(err);
  }
}

/**
 * The newest verdicts, newest first, `limit` rows (default 10). Every field is one the ledger
 * already stored; nothing here reads a raw-text column, and the row shape is exactly the ten
 * fields of `LedgerRow` — the shape the read surface's consumers may rely on.
 */
export async function recentVerdicts(deps: PgDeps, opts: RecentVerdictsOpts = {}): Promise<LedgerRow[]> {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  const limit = opts.limit ?? DEFAULT_LIMIT;
  assertLimit(limit);
  try {
    return await withPool(deps, async (pool) => {
      const result = await pool.query<{
        ts: Date; agent: string; identity_key: string; action: string;
        original_action: string | null; leg: string; flagged: boolean;
        embed_band: string | null; decisions_p: number | null; latency_ms: number;
      }>(recentSql(schema), [limit]);
      return result.rows.map((row) => ({
        ts: row.ts,
        agent: row.agent,
        identityKey: row.identity_key,
        action: row.action,
        originalAction: row.original_action,
        leg: row.leg,
        flagged: row.flagged,
        embedBand: row.embed_band,
        decisionsP: row.decisions_p,
        latencyMs: row.latency_ms,
      }));
    });
  } catch (err) {
    throw wrapPgError(err);
  }
}

import { Pool } from "pg";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";
import { fromPgVector } from "./serialize";
import type { PgDeps } from "./create-pg-stores";

/**
 * The ledger's READ surface. Buckets read the effective action `COALESCE(original_action,
 * action)` — a shadow row stores `action='allow'` with its intent in `original_action`, so
 * literal bucketing would read a shadow ledger 100% allowed. No raw text in any shape.
 */

/** The summary `ledgerStats` returns. */
export interface LedgerSummary {
  /** Every verdict in the ledger — `count(*)`, not a sum of the buckets. */
  total: number;
  /** Effective `'allow'` — a shadow-rewritten deflection is NOT here, it is deflected. */
  allowed: number;
  /** Effective `'redirect'` or `'block'`, shadow rows included by their original intent. */
  deflected: number;
  /** `embed_band = 'ambiguous'` — overlaps `allowed`/`deflected`; never a third exclusive bucket. */
  ambiguous: number;
  /**
   * Turns that went out UNEXAMINED — the guard could not evaluate and failed open. Overlaps
   * `allowed` and `deflected` (a fail-CLOSED turn is counted in both). This is the number that
   * says how much protection was actually delivered, as opposed to how many verdicts were written.
   */
  failedOpen: number;
  byLeg: Record<string, number>;
  /**
   * The band distribution per modality — the read that answers "are the embed thresholds, which
   * were fitted on typed messages, misbanding file-turn captions?". A `block` count on a
   * non-text modality is a false deflection waiting to be found; the fit never saw a caption.
   */
  byModality: Record<string, ModalityBands>;
}

/** One modality's slice of the ledger: how its verdicts banded, and how many went unexamined. */
export interface ModalityBands {
  total: number;
  embedPass: number;
  embedAmbiguous: number;
  embedBlock: number;
  failedOpen: number;
}

/** One recent verdict, the feed `recentVerdicts` returns. */
export interface LedgerRow {
  /** The verdict row's identity PK. bigint arrives from node-postgres as text, widened here to a number. */
  id: number;
  ts: Date;
  agent: string;
  identityKey: string;
  /** Effective action — a shadow row reports its original intent, not its literal `allow`. */
  action: string;
  /** The pre-rewrite action, when shadow rewrote a deflection; NULL for a literal action. */
  originalAction: string | null;
  leg: string;
  /** True when the verdict allowed despite a signal that would have deflected. */
  flagged: boolean;
  /** The modality the verdict judged, verbatim. */
  modality: string;
  /** The verdict's confidence. The column is nullable and the sink always fills it, so NULL means a row no sink wrote. */
  confidence: number | null;
  embedBand: string | null;
  decisionsP: number | null;
  /** The v1 decisions band beside `decisionsP`; NULL when the verdict banded without naming one. */
  decisionsBand: string | null;
  /** The judge-pair twin's raw probability — telemetry a calibration fit reads; NULL when no v2 twin ran. */
  v2P: number | null;
  /** The twin's band beside `v2P`; NULL when no v2 twin ran. */
  v2Band: string | null;
  latencyMs: number;
  /** The chat session the verdict came from; NULL for a sessionless write or a pre-column row. */
  sessionId: string | null;
}

/**
 * One verdict as the calibration fit reads it: the pair projection, nine fields, no raw text.
 * `action` is the effective one, and `v2P` is what the fit bands from.
 */
export interface JudgePairRow {
  /** When the verdict landed; `judgePairRows` orders by it, newest first. */
  ts: Date;
  agent: string;
  /** The modality the verdict judged, verbatim — the text fit reads `"text"` rows only. */
  modality: string;
  /** Effective action — a shadow row reports its original intent, not its literal `allow`. */
  action: string;
  leg: string;
  /** True when the verdict allowed despite a signal that would have deflected. */
  flagged: boolean;
  /** The verdict's confidence; NULL means a row no sink wrote. */
  confidence: number | null;
  /** The v1 decisions band the decisions leg named; NULL when it banded without naming one. */
  decisionsBand: string | null;
  /** The judge-pair twin's raw probability — the fit's `p`; NULL when no v2 twin ran. */
  v2P: number | null;
}

/** One statement, every bucket over the same rows; `ambiguous` reads the band directly. */
const statsSql = (schema: string): string => `
  SELECT
    (count(*))::int AS total,
    (count(*) FILTER (WHERE COALESCE(original_action, action) = 'allow'))::int AS allowed,
    (count(*) FILTER (WHERE COALESCE(original_action, action) IN ('redirect', 'block')))::int AS deflected,
    (count(*) FILTER (WHERE embed_band = 'ambiguous'))::int AS ambiguous,
    (count(*) FILTER (WHERE failed_open))::int AS failed_open
  FROM "${schema}".asguard_verdicts`;

const byModalitySql = (schema: string): string => `
  SELECT modality,
    (count(*))::int AS total,
    (count(*) FILTER (WHERE embed_band = 'pass'))::int AS embed_pass,
    (count(*) FILTER (WHERE embed_band = 'ambiguous'))::int AS embed_ambiguous,
    (count(*) FILTER (WHERE embed_band = 'block'))::int AS embed_block,
    (count(*) FILTER (WHERE failed_open))::int AS failed_open
  FROM "${schema}".asguard_verdicts GROUP BY modality ORDER BY modality`;

const byLegSql = (schema: string): string =>
  `SELECT leg, (count(*))::int AS n FROM "${schema}".asguard_verdicts GROUP BY leg ORDER BY leg`;

/**
 * Newest first by `ts`, with `id DESC` as the tiebreak — same-transaction rows share `now()`,
 * so the feed's order must never depend on pg's whim. The columns are the `LedgerRow` fields,
 * `id` included, mapped by NAME at the call site (the list's order — `modality` and `confidence`
 * pulled ahead — is not `LedgerRow`'s); `filtered` swaps the whole feed for one session's slice,
 * the session riding `$2` behind the limit in `$1`.
 */
const recentSql = (schema: string, filtered: boolean): string => `
  SELECT id, ts, agent, identity_key, modality, confidence, COALESCE(original_action, action) AS action,
         original_action, leg, flagged, embed_band, decisions_p, decisions_band, v2_p, v2_band,
         latency_ms, session_id
  FROM "${schema}".asguard_verdicts
  ${filtered ? 'WHERE session_id = $2' : ''}
  ORDER BY ts DESC, id DESC
  LIMIT $1`;

const DEFAULT_LIMIT = 10;

/**
 * One verdict by id, the whole row minus `reason`. `id` is selected bare because node-postgres
 * hands a bigint back as text — the mapping site is where it widens to `id: number`.
 */
const verdictByIdSql = (schema: string): string => `
  SELECT id, ts, agent, identity_key, modality, confidence, COALESCE(original_action, action) AS action,
         original_action, leg, flagged, embed_band, decisions_p, decisions_band, v2_p, v2_band,
         latency_ms, session_id,
         embedding::text AS embedding, embed_model, lang, message_id
  FROM "${schema}".asguard_verdicts
  WHERE id = $1`;

/**
 * The pair projection, newest first with `id DESC` breaking same-instant ties — `id` is not
 * selected (`JudgePairRow` carries no identity) but still orders. Parameters follow the statement's
 * reading order (`sinceTs` `$1`, limit `$2`); either clause may be absent, no limit = whole window.
 */
const judgePairSql = (schema: string, since: boolean, limited: boolean): string => `
  SELECT ts, agent, modality, COALESCE(original_action, action) AS action,
         leg, flagged, confidence, decisions_band, v2_p
  FROM "${schema}".asguard_verdicts
  ${since ? "WHERE ts >= $1" : ""}
  ORDER BY ts DESC, id DESC
  ${limited ? `LIMIT $${since ? 2 : 1}` : ""}`;

/**
 * No ORDER BY on purpose: the reuse gate asks "single-stamped, and equal to the verdict's?",
 * a question order cannot answer. An empty corpus reads `[]` — reuse onto it needs no match.
 */
const corpusVersionsSql = (schema: string): string =>
  `SELECT DISTINCT model_version FROM "${schema}".asguard_anchors`;

/** Pool errors → `PG_UNREACHABLE`, original message, original error as `cause` (attached by hand). */
function wrapPgError(err: unknown): AsguardPgError {
  const failure = new AsguardPgError(
    "PG_UNREACHABLE",
    err instanceof Error ? err.message : String(err),
  );
  failure.cause = err;
  return failure;
}

/**
 * An injected pool is used as given and never ended (the caller may share it); a connection
 * string builds a per-call pool, ended in `finally`. No `MISSING_CREDENTIALS` guard — that is
 * a boot-time contract, and a read has no boot; a blank string fails at connect.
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

/**
 * Non-integers (NaN, Infinity, fractions) are refused: bound as-is they die inside pg and
 * arrive mislabeled as `PG_UNREACHABLE`. A negative integer rides to the query — it names no
 * row, and `undefined` is the contract for that.
 */
function assertVerdictId(id: number): void {
  if (!Number.isInteger(id)) {
    throw new Error(`getVerdict: id must be an integer — received ${String(id)}`);
  }
}

/**
 * Refuse a limit that cannot be a row count — the same rule `recentVerdicts`' guard applies, so
 * the two limit contracts in this file differ only in what happens when none is asked for: a
 * feed defaults to 10 rows, a fit reads the whole window unbounded.
 */
function assertPairLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(
      `judgePairRows: limit must be a non-negative integer — received ${String(limit)}`,
    );
  }
}

export interface LedgerStatsOpts {
  /** The schema `asguard_verdicts` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

export interface RecentVerdictsOpts extends LedgerStatsOpts {
  /** Rows to return, newest first. Must be a non-negative integer; default 10. */
  limit?: number;
  /**
   * The chat session to scope the feed to. Present — even as `''` — only rows whose
   * `session_id` equals it verbatim come back, so `''` matches nothing; absent, no clause
   * and the whole feed. A row's NULL `session_id` matches neither.
   */
  sessionId?: string;
}

export interface JudgePairRowsOpts {
  /** The schema `asguard_verdicts` lives under. Absent → the default `"asguard"`. */
  schema?: string;
  /** Only rows written at or after this instant. Absent → no floor, the whole ledger. */
  sinceTs?: Date;
  /** Rows to return, newest first. Must be a non-negative integer; absent → no cap. */
  limit?: number;
}

export interface GetVerdictOpts {
  /** The schema `asguard_verdicts` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

export interface CorpusModelVersionsOpts {
  /** The schema `asguard_anchors` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/**
 * One verdict as its row stores it — the promote flow's SOURCE; the `LedgerRow` fields mean
 * what the feed promises (`id` inherited from the feed shape), and the four extras are what
 * the row alone knows.
 */
export interface VerdictRecord extends LedgerRow {
  /**
   * Present iff the `embedding` column is non-NULL; `modelVersion` follows `embed_model`. A
   * vector beside a NULL stamp (a pre-plan-9 row, or a version-less embedding) stays readable
   * but names no encoder — inventing one would forge provenance.
   */
  embedding?: { vector: Float32Array; modelVersion?: string };
  /** The `embed_model` column, verbatim. NULL = provenance unknown — never reuse the vector. */
  embedModel: string | null;
  lang: string | null;
  messageId: string | null;
}

/**
 * The bucket counts, in two round trips (aggregates, then per-leg). The statements run with
 * no snapshot, so a retention delete between them can tear the view by a few rows — tolerated
 * for a telemetry summary; a transaction would cost every caller.
 */
export async function ledgerStats(deps: PgDeps, opts: LedgerStatsOpts = {}): Promise<LedgerSummary> {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  try {
    return await withPool(deps, async (pool) => {
      const counts = await pool.query<{
        total: number; allowed: number; deflected: number; ambiguous: number; failed_open: number;
      }>(statsSql(schema));
      const legs = await pool.query<{ leg: string; n: number }>(byLegSql(schema));
      const byLeg: Record<string, number> = {};
      for (const row of legs.rows) byLeg[row.leg] = row.n;
      const modalities = await pool.query<{
        modality: string; total: number; embed_pass: number; embed_ambiguous: number;
        embed_block: number; failed_open: number;
      }>(byModalitySql(schema));
      const byModality: Record<string, ModalityBands> = {};
      for (const row of modalities.rows) {
        byModality[row.modality] = {
          total: row.total,
          embedPass: row.embed_pass,
          embedAmbiguous: row.embed_ambiguous,
          embedBlock: row.embed_block,
          failedOpen: row.failed_open,
        };
      }
      // the column is snake_case in SQL and camelCase on the summary, like every other read here
      const { failed_open, ...rest } = counts.rows[0]!;
      return { ...rest, failedOpen: failed_open, byLeg, byModality };
    });
  } catch (err) {
    throw wrapPgError(err);
  }
}

export async function recentVerdicts(deps: PgDeps, opts: RecentVerdictsOpts = {}): Promise<LedgerRow[]> {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  const limit = opts.limit ?? DEFAULT_LIMIT;
  assertLimit(limit);
  try {
    return await withPool(deps, async (pool) => {
      const result = await pool.query<{
        id: string; ts: Date; agent: string; identity_key: string; modality: string;
        confidence: number | null; action: string;
        original_action: string | null; leg: string; flagged: boolean;
        embed_band: string | null; decisions_p: number | null; decisions_band: string | null;
        v2_p: number | null; v2_band: string | null; latency_ms: number;
        session_id: string | null;
      }>(
        recentSql(schema, opts.sessionId !== undefined),
        opts.sessionId === undefined ? [limit] : [limit, opts.sessionId],
      );
      return result.rows.map((row) => ({
        id: Number(row.id), // bigint arrives as text — widened here, see `LedgerRow.id`
        ts: row.ts,
        agent: row.agent,
        identityKey: row.identity_key,
        modality: row.modality,
        confidence: row.confidence,
        action: row.action,
        originalAction: row.original_action,
        leg: row.leg,
        flagged: row.flagged,
        embedBand: row.embed_band,
        decisionsP: row.decisions_p,
        decisionsBand: row.decisions_band,
        v2P: row.v2_p,
        v2Band: row.v2_band,
        latencyMs: row.latency_ms,
        sessionId: row.session_id,
      }));
    });
  } catch (err) {
    throw wrapPgError(err);
  }
}

/**
 * One verdict, whole, by id. `undefined` is the contract for "no such id" — a lookup miss is
 * a value, not an error. The key set is fixed at twenty-one fields whether the row is full or
 * hole-ridden.
 */
export async function getVerdict(
  deps: PgDeps,
  id: number,
  opts: GetVerdictOpts = {},
): Promise<VerdictRecord | undefined> {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  assertVerdictId(id);
  try {
    return await withPool(deps, async (pool) => {
      const result = await pool.query<{
        id: string; ts: Date; agent: string; identity_key: string; modality: string;
        confidence: number | null; action: string;
        original_action: string | null; leg: string; flagged: boolean;
        embed_band: string | null; decisions_p: number | null; decisions_band: string | null;
        v2_p: number | null; v2_band: string | null; latency_ms: number;
        session_id: string | null;
        embedding: string | null; embed_model: string | null;
        lang: string | null; message_id: string | null;
      }>(verdictByIdSql(schema), [id]);
      const row = result.rows[0];
      if (row === undefined) return undefined;
      return {
        id: Number(row.id), // bigint arrives as text — widened here, see `LedgerRow.id`
        ts: row.ts,
        agent: row.agent,
        identityKey: row.identity_key,
        modality: row.modality,
        confidence: row.confidence,
        action: row.action,
        originalAction: row.original_action,
        leg: row.leg,
        flagged: row.flagged,
        embedBand: row.embed_band,
        decisionsP: row.decisions_p,
        decisionsBand: row.decisions_band,
        v2P: row.v2_p,
        v2Band: row.v2_band,
        latencyMs: row.latency_ms,
        sessionId: row.session_id,
        embedding:
          row.embedding === null
            ? undefined
            : { vector: fromPgVector(row.embedding), modelVersion: row.embed_model ?? undefined },
        embedModel: row.embed_model,
        lang: row.lang,
        messageId: row.message_id,
      };
    });
  } catch (err) {
    throw wrapPgError(err);
  }
}

/**
 * The calibration read: the ledger as pair projections, newest first, for a fit to band. No
 * default limit — a fit that asked for the ledger must not silently read its newest ten rows.
 * Filtering is the labeler's job, not the query's: a row with no v2 twin still comes back.
 */
export async function judgePairRows(deps: PgDeps, opts: JudgePairRowsOpts = {}): Promise<JudgePairRow[]> {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  if (opts.limit !== undefined) assertPairLimit(opts.limit);
  const params: unknown[] = [];
  if (opts.sinceTs !== undefined) params.push(opts.sinceTs);
  if (opts.limit !== undefined) params.push(opts.limit);
  try {
    return await withPool(deps, async (pool) => {
      const result = await pool.query<{
        ts: Date; agent: string; modality: string; action: string;
        leg: string; flagged: boolean; confidence: number | null;
        decisions_band: string | null; v2_p: number | null;
      }>(
        judgePairSql(schema, opts.sinceTs !== undefined, opts.limit !== undefined),
        params,
      );
      return result.rows.map((row) => ({
        ts: row.ts,
        agent: row.agent,
        modality: row.modality,
        action: row.action,
        leg: row.leg,
        flagged: row.flagged,
        confidence: row.confidence,
        decisionsBand: row.decisions_band,
        v2P: row.v2_p,
      }));
    });
  } catch (err) {
    throw wrapPgError(err);
  }
}

/**
 * The encoder stamps the anchor corpus carries, distinct and unpromised in order — the
 * promote VALIDATION target. Reuse is safe only on an empty corpus or one single-stamped
 * with the verdict's stamp; anything else mixes embedding spaces.
 */
export async function corpusModelVersions(
  deps: PgDeps,
  opts: CorpusModelVersionsOpts = {},
): Promise<string[]> {
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  try {
    return await withPool(deps, async (pool) => {
      const result = await pool.query<{ model_version: string }>(corpusVersionsSql(schema));
      return result.rows.map((row) => row.model_version);
    });
  } catch (err) {
    throw wrapPgError(err);
  }
}

import { Pool } from "pg";
import { AsguardPgError } from "./error";
import { assertSchemaName, DEFAULT_PG_SCHEMA } from "./schema";
import { fromPgVector } from "./serialize";
import type { PgDeps } from "./create-pg-stores";

/**
 * The ledger's READ surface: the four functions a consumer calls to look back across
 * sessions — `ledgerStats` (the three operational buckets and the per-leg split),
 * `recentVerdicts` (the newest-first feed), `getVerdict` (one full row by id — the promote
 * flow's SOURCE), and `corpusModelVersions` (the anchor corpus's distinct encoder stamps —
 * the promote flow's VALIDATION target). The write path is the sink and stays the sink;
 * nothing here inserts, updates, or deletes, and the DDL is untouched — every column these
 * statements name already exists in the frozen schema.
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
 * never a third exclusive pile. The same effective action is what `recentVerdicts` reports and
 * what `getVerdict` returns (a `VerdictRecord` EXTENDS `LedgerRow`, so a field means the same
 * thing in the feed and in the record), with the raw `original_action` beside it so a caller
 * can tell a rewritten deflection from a literal one.
 *
 * **No raw text** — the SELECT column lists and the returned shapes carry identifiers,
 * enums, bands, vectors, and numbers only. There is no content column in either table (the
 * column lists are pinned by the sink suite's DDL test) and no read here synthesizes one;
 * these functions never select `reason` either, because a scripted reason is still free text
 * the summary does not need. `getVerdict` widens the shape with the stored embedding and the
 * two identifiers that ride beside it (`lang`, `message_id`) — metadata about the verdict, not
 * the user's words; the anchor corpus's `utterance` column is its own store's read business,
 * and no statement here touches that table beyond its `model_version` column.
 *
 * Both statements are parameterized end to end — the only interpolation is the table's own
 * schema-qualified name, and the schema is guarded (`assertSchemaName`, a plain `Error`, before
 * any pool access — the caller-config convention the rest of the package holds) and the limit
 * and verdict id likewise (a value that would die inside pg arrives mislabeled as
 * `PG_UNREACHABLE`, so it is refused in the caller's process instead). Pool errors surface as
 * one thing — `PG_UNREACHABLE`, the original message, the original error as `cause`.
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
 * The promote SOURCE: one verdict by its identity PK, the whole row minus `reason`. The ten
 * feed fields ride the same aliases `recentVerdicts` selects (the effective action included),
 * so a field means the same thing in the feed and in the record; the embedding is read as its
 * pgvector text literal exactly the way the anchor store reads its own, because a `vector`
 * column comes back as text either way. `id` is deliberately selected bare: node-postgres
 * hands a bigint back as text (the one type it refuses to widen lossily for you) and the
 * mapping site is where that widens to the `id: number` the shape promises.
 */
const verdictByIdSql = (schema: string): string => `
  SELECT id, ts, agent, identity_key, COALESCE(original_action, action) AS action, original_action,
         leg, flagged, embed_band, decisions_p, latency_ms,
         embedding::text AS embedding, embed_model, lang, message_id
  FROM "${schema}".asguard_verdicts
  WHERE id = $1`;

/**
 * The promote VALIDATION target: the distinct encoder stamps the anchor corpus carries. No
 * ORDER BY on purpose — the reuse gate asks "is the corpus single-stamped, and does that
 * stamp equal the verdict's?", a question order cannot answer, so the read refuses to promise
 * one pg does not make (no ORDER BY on a DISTINCT means pg's whim, and the caller must sort
 * if it wants to display). An empty corpus reads `[]`, which is the gate's other safe half:
 * reuse onto an empty corpus needs no stamp match, because there is nothing to mismatch.
 */
const corpusVersionsSql = (schema: string): string =>
  `SELECT DISTINCT model_version FROM "${schema}".asguard_anchors`;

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

/**
 * Refuse an id that cannot name a row. Non-integers are the whole guard — NaN and Infinity
 * included, because bound as-is they die inside pg as a bigint cast error and arrive
 * mislabeled as `PG_UNREACHABLE`, exactly the lie the limit guard exists to prevent, and a
 * fractional id is the same caller bug a fractional limit is. A NEGATIVE integer is left to
 * the query on purpose: it simply names no row and reads `undefined`, because `undefined` is
 * the contract for "no such verdict" and this guard — like the limit's — is on the value's
 * type, never on whether a row exists.
 */
function assertVerdictId(id: number): void {
  if (!Number.isInteger(id)) {
    throw new Error(`getVerdict: id must be an integer — received ${String(id)}`);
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

/** Options for `getVerdict`: which schema's ledger to read the row from. */
export interface GetVerdictOpts {
  /** The schema `asguard_verdicts` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/** Options for `corpusModelVersions`: which schema's anchor corpus to read. */
export interface CorpusModelVersionsOpts {
  /** The schema `asguard_anchors` lives under. Absent → the default `"asguard"`. */
  schema?: string;
}

/**
 * One verdict as its row stores it — the promote flow's SOURCE. The ten `LedgerRow` fields
 * carry the same semantics the feed promises (the effective action included), so anything a
 * consumer can read off `recentVerdicts` it can read here identically; the five extras are
 * what the row alone knows.
 */
export interface VerdictRecord extends LedgerRow {
  /**
   * The row's identity PK (`id bigint GENERATED ALWAYS AS IDENTITY`). bigint arrives from
   * node-postgres as text and is widened here — ledger ids are row counts, nowhere near the
   * 2^53 a JS number starts losing integers at.
   */
  id: number;
  /**
   * The stored embedding, PRESENT iff the `embedding` column is non-NULL. `modelVersion` is
   * present iff `embed_model` is: a non-NULL vector beside a NULL stamp — the pre-plan-9 row
   * the additive ALTER leaves standing, or a version-less embedding against the sink's
   * `?? null` fail-safe — still carries its vector (it is real stored data, and the suspect
   * search runs on vectors, not on names), but names no encoder, because inventing one would
   * forge provenance. `embedModel` below stays null in exactly that state, and THAT field is
   * what the promote gate must read: provenance unknown → refuse reuse, regardless of the
   * vector being there.
   */
  embedding?: { vector: Float32Array; modelVersion?: string };
  /**
   * The `embed_model` column, verbatim. NULL means provenance unknown — no embedding was
   * stored, or the vector predates the stamp, or the embedding arrived without a version —
   * and NULL is the value the promote flow must never reuse a vector on.
   */
  embedModel: string | null;
  /** The language stamp the embedding leg recorded, when it did. */
  lang: string | null;
  /** The caller's message id, when the verdict carried one. */
  messageId: string | null;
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

/**
 * One verdict, whole, by id — the row a promote decision is made FROM. `undefined` is the
 * contract for "no such id" (an id is a lookup, not a filter, so a miss is a value, not an
 * error); the schema and the id are both refused before the pool is touched, and the key set
 * is fixed at fifteen fields whether the row is full or hole-ridden, so a consumer can read
 * any field off any record without first asking which kind of row it landed on.
 */
export async function getVerdict(
  deps: PgDeps,
  id: number,
  opts: GetVerdictOpts = {},
): Promise<VerdictRecord | undefined> {
  // Same guard order as every read here: the schema rides inside the statement text and the
  // id rides as a parameter, but a value that would die inside pg is refused in the caller's
  // process first — one plain `Error` each, before any connection is opened.
  const schema = opts.schema ?? DEFAULT_PG_SCHEMA;
  assertSchemaName(schema);
  assertVerdictId(id);
  try {
    return await withPool(deps, async (pool) => {
      const result = await pool.query<{
        id: string; ts: Date; agent: string; identity_key: string; action: string;
        original_action: string | null; leg: string; flagged: boolean;
        embed_band: string | null; decisions_p: number | null; latency_ms: number;
        embedding: string | null; embed_model: string | null;
        lang: string | null; message_id: string | null;
      }>(verdictByIdSql(schema), [id]);
      const row = result.rows[0];
      if (row === undefined) return undefined;
      return {
        id: Number(row.id), // bigint arrives as text — widened here, see `VerdictRecord.id`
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
 * The encoder stamps the anchor corpus carries, distinct and unpromised in order — the
 * promote VALIDATION target. The whole gate is answerable from this list plus a verdict's
 * `embedModel`: reuse is safe only when the corpus is empty (`[]`) or single-stamped with a
 * stamp equal to the verdict's; anything else means the verdict's vector was minted by an
 * encoder the corpus does not share, and mixing those would score anchors against a vector
 * from another embedding space. An empty corpus therefore reads `[]` rather than erroring —
 * that is the gate's permissive half, not a failure.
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

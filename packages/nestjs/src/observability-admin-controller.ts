import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import { ApiOkResponse, ApiParam, ApiQuery, ApiTags } from "@nestjs/swagger";
// From the umbrella, not core/storage-pg, for `PgDeps` — same rule as service.ts: the emitted
// .d.ts must reference only this package's declared dependencies (the umbrella re-exports
// `PgDeps` for exactly this reason, asguard/src/index.ts).
import type { PgDeps } from "@triptip-org/asguard";
// The ledger's three reads, imported DIRECTLY from storage-pg rather than from the umbrella —
// the same ruling anchor-admin-controller.ts already applies: the umbrella root is
// deliberately pg-stack-free, and a root re-export of these functions would drag `pg` into
// every import of it. This controller's whole job is reading the pg ledger, so it declares
// the dependency itself (peer + dev in this package's package.json).
import {
  getVerdict,
  ledgerStats,
  recentVerdicts,
  type LedgerRow,
  type VerdictRecord,
} from "@triptip-org/asguard-storage-pg";
import { LedgerRowDto, LedgerSummaryDto, VerdictRecordDto, VerdictsResult } from "./admin-dto";
import { AdminRequiresPgError, type AsguardAdminContext } from "./admin-context";
import { ASGUARD_ADMIN } from "./tokens";

/**
 * The ledger's read-only operator surface: the newest verdicts, one whole record, and the
 * bucket summary — the look-back a consumer needs to calibrate thresholds or investigate a
 * false allow. Everything runs on ONE injected thing — the `ASGUARD_ADMIN` context — and
 * every route reads through storage-pg's read functions over the boot's own `pgDeps`, so a
 * boot without pg cannot answer and says so loudly (`AdminRequiresPgError`) rather than
 * replying from nothing: an empty feed that reads as "nothing happened" is a lie, not a
 * degradation.
 *
 * Not registered by `AsguardModule` — the consumer adds this class to their own module's
 * `controllers` array, behind THEIR auth (asguard ships no auth, and the ledger is the
 * product's behavioral record).
 *
 * One rule every reply holds: **the stored embedding never serializes.** The record route
 * narrows it to `hasEmbedding` + `embedModel` — 768 floats of noise to an operator, and a
 * payload bomb on the route an operator opens first. The feed and the summary carry no
 * embedding-shaped field at all.
 */
@Controller("internal/guard/observability")
@ApiTags("observability")
export class ObservabilityAdminController {
  constructor(@Inject(ASGUARD_ADMIN) private readonly admin: AsguardAdminContext) {}

  /**
   * The feed: newest verdicts first, truncated to `?limit=` (the read's own default of 10
   * when the parameter is absent — the route does not restate a default the ledger read
   * already documents).
   */
  @Get("verdicts")
  @ApiQuery({
    name: "limit",
    required: false,
    description: "How many rows to answer with. Absent leaves the read's own default (10) in "
      + "charge.",
    schema: { type: "integer", minimum: 0 },
  })
  @ApiOkResponse({
    description: "The newest verdicts, newest first — the ten ledger fields per row, no raw "
      + "message text, no embedding.",
    type: VerdictsResult,
  })
  async verdicts(@Query("limit") limit?: string): Promise<VerdictsResult> {
    const parsed = assertLimit(limit);
    const rows = await recentVerdicts(
      this.requirePg("verdicts"),
      parsed === undefined ? {} : { limit: parsed },
    );
    return { verdicts: rows.map(toLedgerRow) };
  }

  /**
   * One verdict, whole — the record a promote decision would be made FROM. `undefined` is
   * the read's contract for "no such id" (an id is a lookup, not a filter), but an operator
   * route cannot render "nothing" as a verdict, so it becomes a loud error naming the id.
   * Negative ids reach the read (they simply name no row — storage's guard is on the value's
   * type, never on whether a row exists, and the not-found error is the honest reply).
   */
  @Get("verdicts/:id")
  @ApiParam({
    name: "id",
    description: "The verdict row's identity PK. A well-formed id that names no row is a loud "
      + "not-found error, not an empty reply.",
    schema: { type: "integer" },
  })
  @ApiOkResponse({
    description: "The whole record — the ten feed fields plus id, hasEmbedding, embedModel, "
      + "lang and messageId. The stored embedding itself never serializes.",
    type: VerdictRecordDto,
  })
  async verdict(@Param("id") id: string): Promise<VerdictRecordDto> {
    const verdictId = assertVerdictIdParam(id);
    const record = await getVerdict(this.requirePg("verdicts/:id"), verdictId);
    if (record === undefined) {
      throw new Error(
        `asguard: no verdict with id ${verdictId} — the ledger has no such row (ids are the `
          + `verdict table's identity PK; GET verdicts lists the live ones)`,
      );
    }
    return toVerdictRecord(record);
  }

  /** The summary: the three operational buckets and the per-leg split of the same rows. */
  @Get("ledger")
  @ApiOkResponse({
    description: "The bucket counts — total, allowed, deflected, and `ambiguous` (a band "
      + "measure that overlaps the other two) — plus the per-leg split.",
    type: LedgerSummaryDto,
  })
  async ledger(): Promise<LedgerSummaryDto> {
    const stats = await ledgerStats(this.requirePg("ledger"));
    const summary: LedgerSummaryDto = {
      total: stats.total,
      allowed: stats.allowed,
      deflected: stats.deflected,
      ambiguous: stats.ambiguous,
      // the per-leg record rides as-is: it is ledgerStats's own freshly built object, and its
      // keys are the legs — exactly the set this reply is supposed to carry
      byLeg: stats.byLeg,
    };
    return summary;
  }

  /**
   * The pg/no-pg ruling at the route boundary: `pgDeps` is key-absent on a memory boot, and
   * a surface that cannot answer without it says so loudly — never an empty reply that reads
   * as "no verdicts yet" or "a quiet ledger".
   */
  private requirePg(surface: string): PgDeps {
    if (this.admin.pgDeps === undefined) throw new AdminRequiresPgError(surface);
    return this.admin.pgDeps;
  }
}

// ─── module-level helpers (never a class member: TypeScript emits a private method into the
// package's .d.ts as a name-only `private x;` — the signature goes nowhere — and a
// non-exported MODULE-level function is elided from the emit entirely. That elision is what
// keeps pg-typed helpers out of a .d.ts this package's dependency list has to resolve. These
// also move no state: pure row-shaped projections.) ───

/**
 * The feed's row: the ten ledger fields written key by key onto the DTO — never a spread, so
 * the reply's key set is fixed no matter what `LedgerRow` grows — with `ts` widened to the
 * ISO string the JSON wire actually carries. NULL columns stay null: the feed's key set is
 * fixed at ten fields, full row or hole-ridden.
 */
function toLedgerRow(row: LedgerRow): LedgerRowDto {
  const dto: LedgerRowDto = {
    ts: row.ts.toISOString(),
    agent: row.agent,
    identityKey: row.identityKey,
    action: row.action,
    originalAction: row.originalAction,
    leg: row.leg,
    flagged: row.flagged,
    embedBand: row.embedBand,
    decisionsP: row.decisionsP,
    latencyMs: row.latencyMs,
  };
  return dto;
}

/**
 * The record route's reply: the same ten-field pick the feed uses (so a field means the same
 * thing in the feed and in the record, the rule the ledger read itself holds), then the
 * record's four extras — with the stored embedding REPLACED by its presence. The vector is
 * never copied, not even conditionally: a present vector with a NULL stamp (the pre-plan-9
 * row) reads `hasEmbedding: true` beside `embedModel: null`, and both facts must survive,
 * because promote reads the stamp as THE provenance authority.
 */
function toVerdictRecord(record: VerdictRecord): VerdictRecordDto {
  const dto: VerdictRecordDto = {
    ts: record.ts.toISOString(),
    agent: record.agent,
    identityKey: record.identityKey,
    action: record.action,
    originalAction: record.originalAction,
    leg: record.leg,
    flagged: record.flagged,
    embedBand: record.embedBand,
    decisionsP: record.decisionsP,
    latencyMs: record.latencyMs,
    id: record.id,
    hasEmbedding: record.embedding !== undefined,
    embedModel: record.embedModel,
    lang: record.lang,
    messageId: record.messageId,
  };
  return dto;
}

/**
 * The feed's truncation. Absent leaves the READ's own default (10) in charge — the route does
 * not restate a default the ledger read already documents. Present-but-not-a-count is a caller
 * bug refused here, for the same reason storage-pg refuses it: a value that would die inside
 * the read's own guard must not arrive mislabeled as a pg failure.
 */
function assertLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`asguard: ?limit= must be a non-negative integer — received "${raw}"`);
  }
  return limit;
}

/**
 * The record route's id, parsed from the path. Everything that cannot be a row id is refused
 * in this process with a message that names the parameter — a value that would die inside pg
 * must not arrive mislabeled as a pg failure. A NEGATIVE integer is NOT refused: it is a
 * well-formed id that simply names no row, and the route's not-found error answers it.
 */
function assertVerdictIdParam(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id)) {
    throw new Error(`asguard: :id must be an integer verdict row id — received "${raw}"`);
  }
  return id;
}

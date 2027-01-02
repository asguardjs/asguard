import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import { ApiOkResponse, ApiParam, ApiQuery, ApiTags } from "@nestjs/swagger";
// From the umbrella, not core/storage-pg — same rule as service.ts: the emitted .d.ts must
// reference only this package's declared dependencies.
import type { PgDeps } from "@asguardjs/asguard";
// These read functions come from storage-pg, not the umbrella: the umbrella root is
// deliberately pg-stack-free, and a root re-export would drag `pg` into every import of it.
import {
  getVerdict,
  ledgerStats,
  recentVerdicts,
  type LedgerRow,
  type VerdictRecord,
} from "@asguardjs/asguard-storage-pg";
import { LedgerRowDto, LedgerSummaryDto, VerdictRecordDto, VerdictsResult } from "./admin-dto";
import { AdminRequiresPgError, type AsguardAdminContext } from "./admin-context";
import { ASGUARD_ADMIN } from "./tokens";

/** The ledger's read-only operator surface: the feed, one whole record, the bucket summary.
 * Not registered by `AsguardModule` — the consumer mounts it behind their own auth. pg-only,
 * and the stored embedding never serializes. */
@Controller("internal/guard/observability")
@ApiTags("observability")
export class ObservabilityAdminController {
  constructor(@Inject(ASGUARD_ADMIN) private readonly admin: AsguardAdminContext) {}

  /** The feed: newest verdicts first, truncated to `?limit=` (absent → the read's default 10),
   * optionally scoped to one chat session with `?sessionId=`. */
  @Get("verdicts")
  @ApiQuery({
    name: "sessionId",
    required: false,
    description: "Only this session's verdicts. Absent reads the unfiltered feed.",
    schema: { type: "string" },
  })
  @ApiQuery({
    name: "limit",
    required: false,
    description: "How many rows to answer with. Absent leaves the read's own default (10) in "
      + "charge.",
    schema: { type: "integer", minimum: 0 },
  })
  @ApiOkResponse({
    description: "The newest verdicts, newest first — the twelve ledger fields per row, no raw "
      + "message text, no embedding.",
    type: VerdictsResult,
  })
  async verdicts(
    @Query("limit") limit?: string,
    @Query("sessionId") sessionId?: string,
  ): Promise<VerdictsResult> {
    const parsed = assertLimit(limit);
    const rows = await recentVerdicts(
      this.requirePg("verdicts"),
      parsed === undefined
        ? { schema: this.admin.schema, sessionId }
        : { limit: parsed, schema: this.admin.schema, sessionId },
    );
    return { verdicts: rows.map(toLedgerRow) };
  }

  /** One verdict, whole — the record a promote decision would be made FROM. A miss becomes a
   * loud error naming the id: an operator route cannot render "nothing" as a verdict. */
  @Get("verdicts/:id")
  @ApiParam({
    name: "id",
    description: "The verdict row's identity PK. A well-formed id that names no row is a loud "
      + "not-found error, not an empty reply.",
    schema: { type: "integer" },
  })
  @ApiOkResponse({
    description: "The whole record — the twelve feed fields plus hasEmbedding, embedModel, "
      + "lang and messageId. The stored embedding itself never serializes.",
    type: VerdictRecordDto,
  })
  async verdict(@Param("id") id: string): Promise<VerdictRecordDto> {
    const verdictId = assertVerdictIdParam(id);
    const record = await getVerdict(this.requirePg("verdicts/:id"), verdictId, {
      schema: this.admin.schema,
    });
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
    const stats = await ledgerStats(this.requirePg("ledger"), { schema: this.admin.schema });
    const summary: LedgerSummaryDto = {
      total: stats.total,
      allowed: stats.allowed,
      deflected: stats.deflected,
      ambiguous: stats.ambiguous,
      // ledgerStats's own freshly built objects — their keys are exactly the sets this reply carries
      byLeg: stats.byLeg,
      failedOpen: stats.failedOpen,
      byModality: stats.byModality,
    };
    return summary;
  }

  /** The pg/no-pg ruling at the route boundary — loud, never an empty reply. */
  private requirePg(surface: string): PgDeps {
    if (this.admin.pgDeps === undefined) throw new AdminRequiresPgError(surface);
    return this.admin.pgDeps;
  }
}

// Module-level helpers, never class members: TypeScript emits a private method into the .d.ts
// as a name-only `private x;`, and a non-exported module-level function is elided from the
// emit — which is what keeps pg-typed helpers out of a .d.ts this package has to resolve.

/** The feed's row: the twelve ledger fields key by key, never a spread, with `ts` widened to ISO. */
function toLedgerRow(row: LedgerRow): LedgerRowDto {
  const dto: LedgerRowDto = {
    id: row.id,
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
    sessionId: row.sessionId,
  };
  return dto;
}

/** The record route's reply: the feed's twelve fields plus the four extras, with the stored
 * embedding REPLACED by its presence — a present vector with a NULL stamp reads `hasEmbedding:
 * true` beside `embedModel: null`, and both facts survive (promote reads the stamp as provenance). */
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
    sessionId: record.sessionId,
    id: record.id,
    hasEmbedding: record.embedding !== undefined,
    embedModel: record.embedModel,
    lang: record.lang,
    messageId: record.messageId,
  };
  return dto;
}

/** Absent leaves the read's own default (10); a non-count is a caller bug, refused here. */
function assertLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`asguard: ?limit= must be a non-negative integer — received "${raw}"`);
  }
  return limit;
}

/** The path id. A NEGATIVE integer is NOT refused: it names no row, and the route's not-found
 * error answers it. */
function assertVerdictIdParam(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id)) {
    throw new Error(`asguard: :id must be an integer verdict row id — received "${raw}"`);
  }
  return id;
}

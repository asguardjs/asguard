import { Controller, Delete, Get, Inject, Param } from "@nestjs/common";
import { ApiOkResponse, ApiParam, ApiTags } from "@nestjs/swagger";
// From the umbrella, not core — same rule as service.ts: the emitted .d.ts must reference
// only this package's declared dependencies.
import type { DriftRow } from "@triptip-org/asguard";
import { DriftEntryDto, DriftListResult } from "./admin-dto";
import type { AsguardAdminContext } from "./admin-context";
import { ASGUARD_ADMIN } from "./tokens";

/** The drift operator surface: who is accumulating toward a block, and the reset that lifts
 * one. Not registered by `AsguardModule` — the consumer mounts it behind their own auth.
 * `blocked` is computed against the request's clock, not echoed. */
@Controller("internal/guard/drift")
@ApiTags("drift")
export class DriftAdminController {
  constructor(@Inject(ASGUARD_ADMIN) private readonly admin: AsguardAdminContext) {}

  /** The drift ledger: every identity with a stored row, streaks included, blocked or not. */
  @Get()
  @ApiOkResponse({
    description: "One entry per identity with a stored row — the ones walking toward a block "
      + "as well as the ones under one. Order is the store's (the port promises none).",
    type: DriftListResult,
  })
  async list(): Promise<DriftListResult> {
    const rows = await this.admin.stores.driftStore.listBlocked();
    // ONE clock reading per request, so the list cannot disagree with itself mid-iteration.
    const now = Date.now();
    return { entries: rows.map((row) => toDriftEntry(row, now)) };
  }

  /** The operator's reset: the identity's whole row goes — window AND streak. */
  @Delete(":identityKey")
  @ApiParam({
    name: "identityKey",
    description: "The identity to lift — the key the caller named on their checks. An unknown "
      + "key deletes nothing and answers the same (the intent is already true there).",
    schema: { type: "string" },
  })
  @ApiOkResponse({
    description: "The row is gone — window and streak both. The next check by that identity "
      + "starts from streak 0.",
    schema: {
      type: "object",
      required: ["unblocked"],
      properties: {
        unblocked: {
          type: "boolean",
          description: "Always true — the port deletes nothing and throws nothing.",
        },
      },
    },
  })
  async unblock(@Param("identityKey") identityKey: string): Promise<{ unblocked: true }> {
    await this.admin.stores.driftStore.unblock(identityKey);
    return { unblocked: true };
  }
}

// Module-level helpers, never class members: TypeScript emits a private method into the .d.ts
// as a name-only `private x;`, and a non-exported module-level function is elided from the
// emit — which is what keeps pg-typed helpers out of a .d.ts this package has to resolve.

/** The port's `DriftRow` written key by key onto the DTO — never a spread, so the key set is
 * fixed — with `blockedUntil` widened to its ISO string. No window omits it, never null. */
function toDriftEntry(row: DriftRow, now: number): DriftEntryDto {
  const entry: DriftEntryDto = {
    identityKey: row.identityKey,
    streak: row.streak,
    // computed, not echoed: liveness is answered against the request's clock
    blocked: row.blockedUntil !== undefined && row.blockedUntil.getTime() > now,
  };
  if (row.blockedUntil !== undefined) entry.blockedUntil = row.blockedUntil.toISOString();
  return entry;
}

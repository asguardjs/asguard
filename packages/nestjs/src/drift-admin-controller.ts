import { Controller, Delete, Get, Inject, Param } from "@nestjs/common";
import { ApiOkResponse, ApiParam, ApiTags } from "@nestjs/swagger";
// From the umbrella, not core — same rule as service.ts: the emitted .d.ts must reference
// only this package's declared dependencies. `DriftRow` is the port's named row type, which
// the umbrella root re-exports for exactly this reason (asguard/src/index.ts).
import type { DriftRow } from "@triptip-org/asguard";
import { DriftEntryDto, DriftListResult } from "./admin-dto";
import type { AsguardAdminContext } from "./admin-context";
import { ASGUARD_ADMIN } from "./tokens";

/**
 * The drift operator surface: who is accumulating toward a block, and the reset that lifts
 * one. Everything runs on ONE injected thing — the `ASGUARD_ADMIN` context's `stores.
 * driftStore` — so this controller is a pure projection of the armed boot: no pg, no
 * embedding, no config read. It is the one admin surface whose whole ledger is
 * memory-store-native, so it works on every boot, memory boots included.
 *
 * Not registered by `AsguardModule` — the consumer adds this class to their own module's
 * `controllers` array, behind THEIR auth (asguard ships no auth, and lifting a block is a
 * moderation decision).
 *
 * Two rules the routes hold over the raw store:
 *
 *  1. **`blocked` is computed here, not echoed.** The store's row says only when a window
 *     ENDS; the list route answers against the request's clock, so an expired window keeps
 *     its `blockedUntil` (the operator can still see — and lift — the row) while `blocked`
 *     reads false. Echoing the store's `isBlocked` instead would erase exactly that
 *     distinction, and an expired row would silently unsee itself.
 *
 *  2. **The reset lifts the whole row.** DELETE answers `{ unblocked: true }` for an unknown
 *     key too — the port deletes nothing and throws nothing — because the operator's intent
 *     ("this identity must read as never-blocked") is already true there.
 */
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
    // ONE clock reading per request: every entry's `blocked` is answered against the same
    // instant, so the list cannot disagree with itself mid-iteration.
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

// ─── module-level helpers (never a class member: TypeScript emits a private method into the
// package's .d.ts as a name-only `private x;` — the signature goes nowhere — and a
// non-exported MODULE-level function is elided from the emit entirely. That elision is what
// keeps pg-typed helpers out of a .d.ts this package's dependency list has to resolve. These
// also move no state: pure row-shaped projections.) ───

/**
 * The entry the list answers with: the port's `DriftRow` written key by key onto the DTO —
 * never a spread, so the reply's key set is fixed no matter what the row grows — with
 * `blockedUntil` widened to its ISO string and `blocked` computed against the request's
 * clock. A row with no window omits `blockedUntil` entirely (the port's own absence rule,
 * never null).
 */
function toDriftEntry(row: DriftRow, now: number): DriftEntryDto {
  const entry: DriftEntryDto = {
    identityKey: row.identityKey,
    streak: row.streak,
    // computed, not echoed: liveness is a read-time fact, answered against the request's clock
    blocked: row.blockedUntil !== undefined && row.blockedUntil.getTime() > now,
  };
  if (row.blockedUntil !== undefined) entry.blockedUntil = row.blockedUntil.toISOString();
  return entry;
}

import type { Provider } from "@nestjs/common";
// From the umbrella, not core/storage-pg — same rule as service.ts: the emitted .d.ts must
// reference only this package's one declared dependency, so a non-hoisting install still
// resolves its types. `StoresBundle` and `PgDeps` are umbrella-root re-exports for exactly
// this reason (asguard/src/index.ts).
import type {
  AsguardGuard,
  AsguardWiring,
  AsguardWiringResult,
  PgDeps,
  StoresBundle,
} from "@triptip-org/asguard";
import type { AsguardModuleOptions } from "./module";
import { ASGUARD_ADMIN, ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";

/**
 * What the admin controllers inject under `ASGUARD_ADMIN`: the armed boot, normalized. The
 * umbrella's `AsguardWiringResult` already carries every field — but its contract hands back
 * `StoresBundle & { close() }` (a type about LIFETIME, which is the service's concern) and a
 * `pgDeps` whose presence depends on the boot path. This projection is the one shape the
 * resource controllers all read, so a controller never re-derives "which bundle backs this
 * guard" or "is there pg behind me" from the raw wiring result.
 */
export interface AsguardAdminContext {
  /** The armed cascade — the same object `TopicGuardService.check` reads. */
  guard: AsguardGuard;
  /**
   * config, modeStore, sink, seed, errors — plus the three admin-only handles: `embedding`
   * (the ONLY sanctioned write-path embed outside the cascade: a promoted anchor is re-embedded
   * through it so the fresh vector carries the corpus's encoder), `familyOf(cluster)`, and
   * `corpusVersion` (the stamp a promoted anchor MUST carry, or the wiring's
   * `anchorFilter.corpusVersion` load filter hides it from the cascade).
   */
  wiring: AsguardWiring;
  /**
   * The bundle THIS guard armed with, whichever boot path built it — the pg bundle, a
   * consumer-passed `stores` merged over the memory defaults, or the memory defaults alone.
   * `close()` rides the wiring result's type, NOT this one: teardown is
   * `TopicGuardService.onModuleDestroy`'s one job, and a controller closing the same pool a
   * second time is pg-pool's "Called end on pool more than once" rejection. The controllers
   * read stores through here and never end it.
   */
  stores: StoresBundle;
  /**
   * The `pg` config that built the bundle, handed straight back — the read-side inlet for the
   * verdict record, the ledger summary, the nearest-anchor suspect search and the
   * verdict-vector promote, which all read through storage-pg's helpers rather than through
   * the bundle's ports. Key-ABSENT when no pg built it (an in-memory boot, or a consumer's own
   * `stores` bundle — the caller already holds that config, so the wiring echoes none), so
   * `"pgDeps" in ctx` is the honest pg/no-pg test and a surface that needs it throws
   * `AdminRequiresPgError` instead of answering from nothing. May carry credentials: never
   * print, log, or serialize it.
   */
  pgDeps?: PgDeps;
}

/**
 * Raised by the admin surfaces whose backing reads are pg-only — the verdict record, the
 * ledger summary, the nearest-anchor suspect search, the verdict-vector promote — when the
 * boot that armed them has no `pgDeps` (an in-memory boot, or one built from a consumer's own
 * `stores` bundle). WHY-first: the constructor takes the SURFACE, so the message says what
 * degraded and why ("this boot has no pgDeps") rather than leaking an `undefined` that reads
 * as a guard bug. Controllers throw it; they never fall back to an empty list that would read
 * as "nothing drifted" — on a storage question, silence is a lie, not a degradation.
 */
export class AdminRequiresPgError extends Error {
  constructor(surface: string) {
    super(
      `asguard: ${surface} needs pg storage — this boot has no pgDeps `
        + `(in-memory or consumer-stores boot)`,
    );
    this.name = "AdminRequiresPgError";
  }
}

/**
 * The provider behind `ASGUARD_ADMIN`: a pure projection of `ASGUARD_WIRING`'s already-awaited
 * result — no I/O, no decisions, so every controller reads one normalized shape regardless of
 * which `forRoot`/`forRootAsync` boot produced it. Registered by both factories and EXPORTED,
 * because the controllers live in the CONSUMER's module and Nest resolves their constructors
 * against the dynamic module's exports only.
 */
export function adminContextProvider(): Provider {
  return {
    provide: ASGUARD_ADMIN,
    inject: [ASGUARD_WIRING, ASGUARD_OPTIONS],
    /**
     * The inject list names the module's whole boot — options + wiring — because that is what
     * the context is a projection of. No field is read off the options today (everything the
     * admin surface needs rides the wiring result): the `_` is deliberate, and a controller
     * that surfaces the registry (`agents`) or the copy extends THIS projection rather than
     * growing a second token.
     */
    useFactory: (armed: AsguardWiringResult, _options: AsguardModuleOptions): AsguardAdminContext => ({
      guard: armed.guard,
      wiring: armed.wiring,
      stores: armed.stores,
      // key-absent, mirroring the umbrella: present-undefined would make `"pgDeps" in ctx`
      // true on a memory boot and turn the pg test into a truthiness check
      ...(armed.pgDeps === undefined ? {} : { pgDeps: armed.pgDeps }),
    }),
  };
}

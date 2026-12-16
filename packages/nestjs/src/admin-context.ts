import type { Provider } from "@nestjs/common";
// From the umbrella, not core/storage-pg: the emitted .d.ts must reference only this package's
// one declared dependency, so a non-hoisting install still resolves its types.
import type {
  AsguardGuard,
  AsguardWiring,
  AsguardWiringResult,
  PgDeps,
  StoresBundle,
} from "@triptip-org/asguard";
// The schema DEFAULT the reads normalize against — a value import, but only a `string` reaches
// the .d.ts, so the emitted types still name nothing storage-pg-shaped.
import { DEFAULT_PG_SCHEMA } from "@triptip-org/asguard-storage-pg";
import type { AsguardModuleOptions } from "./module";
import { ASGUARD_ADMIN, ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";

/** The armed boot, normalized: the one shape every admin controller reads, so none re-derives
 * "which bundle backs this guard" or "is there pg behind me" off the raw wiring result. */
export interface AsguardAdminContext {
  /** The armed cascade — the same object `TopicGuardService.check` reads. */
  guard: AsguardGuard;
  /** Stores/sink/seed plus the admin-only handles: `embedding` (the one sanctioned write-path
   * embed), `familyOf(cluster)`, and `corpusVersion` (the stamp a promoted anchor must carry). */
  wiring: AsguardWiring;
  /** The bundle this boot armed with. `close()` rides the wiring result's type, not this one:
   * teardown is the service's job, and closing the same pool twice is pg-pool's rejection. */
  stores: StoresBundle;
  /** The Postgres schema the bundle provisioned under — `options.schema` when named, else
   * storage-pg's default `"asguard"`. Every ledger read through this context passes it, so a
   * consumer who provisioned under their own schema reads THEIR rows back instead of loud
   * not-found against the default. Plain data: safe to print, unlike `pgDeps`. */
  schema: string;
  /** The `pg` config that built the bundle, for the verdict/ledger/promote reads through
   * storage-pg's helpers. Key-absent when no pg built it, so `"pgDeps" in ctx` is the honest
   * pg test. May carry credentials: never print, log, or serialize it. */
  pgDeps?: PgDeps;
}

/** Raised by the pg-only admin surfaces when the boot has no `pgDeps`. Controllers throw it,
 * never fall back to an empty list that would read as "nothing drifted": on a storage question,
 * silence is a lie, not a degradation. */
export class AdminRequiresPgError extends Error {
  constructor(surface: string) {
    super(
      `asguard: ${surface} needs pg storage — this boot has no pgDeps `
        + `(in-memory or consumer-stores boot)`,
    );
    this.name = "AdminRequiresPgError";
  }
}

/** The provider behind `ASGUARD_ADMIN`: a pure projection of the already-awaited wiring result.
 * Exported because the controllers live in the consumer's module, and Nest resolves foreign
 * controllers against the dynamic module's exports only. */
export function adminContextProvider(): Provider {
  return {
    provide: ASGUARD_ADMIN,
    inject: [ASGUARD_WIRING, ASGUARD_OPTIONS],
    /** Injects options + wiring (what this is a projection of); a controller that needs the
     * registry or the copy extends this projection rather than growing a second token. */
    useFactory: (armed: AsguardWiringResult, options: AsguardModuleOptions): AsguardAdminContext => ({
      guard: armed.guard,
      wiring: armed.wiring,
      stores: armed.stores,
      // the same normalization createPgStores applies at construction: the reads must name the
      // schema the tables actually live under
      schema: options.schema ?? DEFAULT_PG_SCHEMA,
      // key-absent, mirroring the umbrella: present-undefined would turn the pg test into truthiness
      ...(armed.pgDeps === undefined ? {} : { pgDeps: armed.pgDeps }),
    }),
  };
}

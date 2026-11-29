// The package's public surface: the pgvector text-literal helpers (both directions of the
// round trip), the storage error, the schema of record (its DDL and the provisioners that
// run it), and the store factory. The DDL strings are exported because a consumer embedding
// asguard into its own migration system needs the exact statements — copying them here would
// fork the schema. The verdict sink lands in a later task behind the same slot.

export { AsguardPgError } from "./error";
export { assertUnitVector, fromPgVector, toPgVector } from "./serialize";
export {
  ANCHORS_DDL, ANCHORS_INDEX_DDL, DRIFT_DDL, MODES_DDL,
  VECTOR_EXTENSION_DDL, VERDICTS_DDL, VERDICTS_TS_INDEX_DDL,
  provisionAnchors, provisionDrift, provisionModes, provisionStores, provisionVerdicts,
  type ProvisionOpts, type ProvisionResult,
} from "./schema";
export { createPgAnchorStore, type PgAnchorStoreOpts } from "./pg-anchor-store";
export { createPgDriftStore } from "./pg-drift-store";
export { createPgModeStore, type PgModeStoreOpts } from "./pg-mode-store";
export { createPgStores, type PgDeps, type PgStores, type PgStoresOpts } from "./create-pg-stores";

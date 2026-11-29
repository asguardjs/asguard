// The package's public surface: the pgvector text-literal helpers, the storage error, the
// schema of record (its DDL and the provisioners that run it), and the store factory. The
// DDL strings are exported because a consumer embedding asguard into its own migration
// system needs the exact statements — copying them here would fork the schema. The stores
// themselves land in later tasks behind the same slot.

export { AsguardPgError } from "./error";
export { assertUnitVector, toPgVector } from "./serialize";
export {
  ANCHORS_DDL, ANCHORS_INDEX_DDL, DRIFT_DDL, MODES_DDL,
  VECTOR_EXTENSION_DDL, VERDICTS_DDL, VERDICTS_TS_INDEX_DDL,
  provisionAnchors, provisionDrift, provisionModes, provisionStores, provisionVerdicts,
  type ProvisionOpts, type ProvisionResult,
} from "./schema";
export { createPgDriftStore } from "./pg-drift-store";
export { createPgModeStore, type PgModeStoreOpts } from "./pg-mode-store";
export { createPgStores, type PgDeps, type PgStores, type PgStoresOpts } from "./create-pg-stores";

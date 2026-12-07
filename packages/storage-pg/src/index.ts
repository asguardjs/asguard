// The package's public surface: the pgvector text-literal helpers (both directions of the
// round trip), the storage error, the schema of record (its DDL and the provisioners that
// run it), the store factory, and the retention job the factory's method delegates to. The
// DDL is exported because a consumer embedding asguard into its own migration system needs
// the exact statements — copying them here would fork the schema. The `*_DDL` constants are
// the default deployment's statements; a consumer naming its own schema builds them from the
// same `*Ddl(schema)` functions instead. All four stores are pg now, the verdict sink
// included.

export { AsguardPgError } from "./error";
export { assertUnitVector, fromPgVector, toPgVector } from "./serialize";
export {
  ANCHORS_DDL, ANCHORS_INDEX_DDL, DRIFT_DDL, MODES_DDL,
  VECTOR_EXTENSION_DDL, VERDICTS_DDL, VERDICTS_TS_INDEX_DDL,
  anchorsDdl, anchorsIndexDdl, createSchemaDdl, driftDdl, modesDdl,
  verdictsDdl, verdictsEmbedModelDdl, verdictsTsIndexDdl,
  DEFAULT_PG_SCHEMA,
  provisionAnchors, provisionDrift, provisionModes, provisionStores, provisionVerdicts,
  type ProvisionOpts, type ProvisionResult,
} from "./schema";
export { createPgAnchorStore, type PgAnchorStoreOpts } from "./pg-anchor-store";
export { createPgDriftStore, type PgDriftStoreOpts } from "./pg-drift-store";
export { createPgModeStore, type PgModeStoreOpts } from "./pg-mode-store";
export { createPgVerdictSink, type PgSinkInput, type PgVerdictSinkOpts } from "./pg-verdict-sink";
export {
  createPgStores,
  type PgDeps, type PgStorageInfo, type PgStores, type PgStoresOpts,
} from "./create-pg-stores";
export { runRetention, type RetentionOpts } from "./retention";
// The ledger's read side, next to its writer: the same schema knowledge, the same schema
// guard, and no raw text in either the statements or the returned rows. The record-level
// pair (`getVerdict` / `corpusModelVersions`) is the promote flow's source and validation
// target, exported beside the aggregates it sits next to.
export {
  corpusModelVersions, getVerdict, ledgerStats, recentVerdicts,
  type CorpusModelVersionsOpts, type GetVerdictOpts, type LedgerRow,
  type LedgerStatsOpts, type LedgerSummary, type RecentVerdictsOpts, type VerdictRecord,
} from "./ledger-read";

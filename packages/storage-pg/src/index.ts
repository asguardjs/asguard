// Public surface. The DDL is exported so a consumer's migration system runs the exact
// statements instead of forking the schema; `*_DDL` are the default schema's, custom schemas
// build from the `*Ddl(schema)` functions.

export { AsguardPgError } from "./error";
export { assertUnitVector, fromPgVector, toPgVector } from "./serialize";
export {
  ANCHORS_DDL, ANCHORS_INDEX_DDL, DRIFT_DDL, MODES_DDL, THRESHOLDS_DDL,
  VECTOR_EXTENSION_DDL, VERDICTS_DDL, VERDICTS_TS_INDEX_DDL, VERDICTS_SESSION_TS_INDEX_DDL,
  anchorsDdl, anchorsIndexDdl, createSchemaDdl, driftDdl, failModesDdl, modesDdl, thresholdsDdl,
  verdictsFailedOpenDdl,
  verdictsDdl, verdictsEmbedModelDdl, verdictsSessionIdDdl, verdictsSessionTsIndexDdl, verdictsTsIndexDdl,
  verdictsV2BandColumnDdl, verdictsV2PColumnDdl,
  DEFAULT_PG_SCHEMA,
  provisionAnchors, provisionDrift, provisionFailModes, provisionModes, provisionStores, provisionThresholds,
  provisionVerdicts,
  type ProvisionOpts, type ProvisionResult,
} from "./schema";
export { createPgAnchorStore, type PgAnchorStoreOpts } from "./pg-anchor-store";
export { createPgDriftStore, type PgDriftStoreOpts } from "./pg-drift-store";
export { createPgFailModeStore, type PgFailModeStoreOpts } from "./pg-fail-mode-store";
export { createPgModeStore, type PgModeStoreOpts } from "./pg-mode-store";
export { createPgThresholdStore, type PgThresholdStoreOpts } from "./pg-threshold-store";
export { createPgVerdictSink, type PgSinkInput, type PgVerdictSinkOpts } from "./pg-verdict-sink";
export {
  createPgStores,
  type PgDeps, type PgStorageInfo, type PgStores, type PgStoresOpts,
} from "./create-pg-stores";
export { runRetention, type RetentionOpts } from "./retention";
// The ledger's read side: same schema knowledge and guard, no raw text in statements or rows.
export {
  corpusModelVersions, getVerdict, judgePairRows, ledgerStats, recentVerdicts,
  type CorpusModelVersionsOpts, type GetVerdictOpts, type JudgePairRow, type JudgePairRowsOpts,
  type LedgerRow, type LedgerStatsOpts, type LedgerSummary, type RecentVerdictsOpts, type VerdictRecord,
} from "./ledger-read";

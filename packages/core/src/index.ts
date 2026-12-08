// The package's public surface. Everything a consumer needs to assemble the cascade —
// the orchestrator factory, both judge legs, the drift tracker, the cache primitives,
// the in-memory reference stores, the ports/types they are written against, and the
// calibrated defaults — is re-exported here and nowhere else. Core ships zero
// dependencies: the world arrives as ports.

// ─── the cascade ───
export { createTopicGuard, type TopicGuardDeps } from "./orchestrator";
export { EmbedTextLeg, buildCentroids, scoreVector,
         type AnchorFamily, type Centroid, type EmbedTextLegDeps,
         type ScoreThresholds, type VectorScore } from "./legs/embed-text.leg";
export { DecisionsLeg, type DecisionsLegDeps } from "./legs/decisions.leg";
export { DriftTracker, type DriftTrackerDeps } from "./drift";

// ─── runtime primitives ───
export { TtlCache, hashContent } from "./cache";

// ─── reference stores ───
export { createMemoryStores, type AnchorFilter, type StoresBundle } from "./memory-stores";

// ─── anchor packs (the pure composer + the pack contract) ───
export {
  composeAnchors,
  type AsguardAnchorPack, type ComposeResult, type ComposedAnchor,
  type LocalAnchorGroup, type PackCluster,
} from "./anchor-pack";

// ─── ports, types, and the calibrated defaults ───
export {
  DEFAULT_CONFIG, BLOCK_REASON, REDIRECT_REASON, resolveThresholds,
  type AnchorRow, type AnchorStore, type BandFields, type DecisionAnswer,
  type DecisionBand, type DecisionPort, type DriftRow, type DriftStore, type EmbedBand,
  type EmbeddingPort, type GuardInput, type GuardLeg, type GuardMode,
  type LegResult, type LoggerPort, type Modality, type ModeStore,
  type ThresholdOverrides, type TopicGuardConfig, type Verdict, type VerdictAction,
  type VerdictSink,
} from "./types";

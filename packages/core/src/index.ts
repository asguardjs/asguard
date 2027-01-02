// The package's public surface, re-exported here and nowhere else. Core ships zero
// dependencies: the world arrives as ports.

export { createTopicGuard, type TopicGuardDeps } from "./orchestrator";
export { EmbedTextLeg, buildCentroids, scoreVector,
         type AnchorFamily, type Centroid, type EmbedTextLegDeps,
         type ScoreThresholds, type VectorScore } from "./legs/embed-text.leg";
export { bandOf, DecisionsLeg, type DecisionsLegDeps } from "./legs/decisions.leg";
export { JudgePairLeg, type JudgePairLegDeps } from "./legs/judge-pair.leg";
export { DriftTracker, type DriftTrackerDeps } from "./drift";

export { TtlCache, hashContent } from "./cache";

export { createMemoryStores, type AnchorFilter, type StoresBundle } from "./memory-stores";

export {
  composeAnchors,
  type AsguardAnchorPack, type ComposeResult, type ComposedAnchor,
  type LocalAnchorGroup, type PackCluster,
} from "./anchor-pack";

export {
  DEFAULT_CONFIG, BLOCK_REASON, REDIRECT_REASON, resolveThresholds,
  type AnchorRow, type Attachment, type AnchorStore, type BandFields, type DecisionAnswer,
  type DecisionBand, type DecisionPort, type DriftRow, type DriftStore, type EmbedBand,
  type EmbeddingPort, type GuardInput, type GuardLeg, type GuardLegContext, type GuardMode,
  type FailMode, type FailModeStore, type LegResult, type LoggerPort, type Modality, type ModeStore,
  type StoredBands, type ThresholdOverrides, type ThresholdStore, type TopicGuardConfig,
  type Verdict, type VerdictAction, type VerdictSink,
} from "./types";

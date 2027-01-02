// The package's public surface: the module, the injectable service, the operator controllers,
// the DTOs Swagger documents, the refusal copy, the tokens.
export { ASGUARD_ADMIN, ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";
// The admin surface's normalized context, plus the error a pg-only surface throws.
export {
  adminContextProvider,
  AdminRequiresPgError,
  type AsguardAdminContext,
} from "./admin-context";
export {
  TopicGuardService,
  DEFAULT_REDIRECT_COPY,
  DEFAULT_BLOCK_COPY,
  type AgentStatus,
  type StoredThreshold,
  type ThresholdFlip,
  type ThresholdSource,
  type ThresholdView,
} from "./service";
// DTO classes — bodies the ValidationPipe validates and replies Swagger documents. Classes,
// not interfaces: they have to exist at runtime for both to read.
export { CheckBody, CheckResult, SetModeBody, ModeFlip, ModeFlipResponse } from "./admin-dto";
// The anchor corpus's DTOs (`SuspectAnchorDto`, `VerdictSummary` and `AnchorSuggestion` ride
// inside `SuspectsResult`/`PromotePreview`, exported so a consumer can name the parts too).
export {
  AnchorListResult,
  AnchorRowDto,
  CreateAnchorBody,
  PromoteBody,
  PromotePreview,
  PromoteResult,
  SuspectsResult,
  SuspectAnchorDto,
  VerdictSummary,
  AnchorSuggestion,
} from "./admin-dto";
// Not registered by AsguardModule — the consumer adds them to their own `controllers` array,
// behind their own auth.
export { GuardAdminController } from "./admin-controller";
export { GUARD_ADMIN_CONTROLLERS, buildAsguardOpenAPIDocument } from "./openapi";
export { AnchorAdminController } from "./anchor-admin-controller";
// The drift surface (memory-store-native, works on every boot) and the pg observability surface.
export { DriftAdminController } from "./drift-admin-controller";
export { ObservabilityAdminController } from "./observability-admin-controller";
// The judge-bands surface: mounted separately, like every other operator controller.
export { ThresholdsAdminController } from "./thresholds-admin-controller";
export {
  DriftEntryDto,
  DriftListResult,
  LedgerRowDto,
  LedgerSummaryDto,
  VerdictRecordDto,
  VerdictsResult,
  StoredThresholdDto,
  StoredThresholdsResult,
  ThresholdBandsDto,
  ThresholdFlipDto,
  ThresholdFlipResponse,
  ThresholdsBody,
  ThresholdViewDto,
} from "./admin-dto";
export { AsguardModule, type AsguardModuleOptions } from "./module";
// The number `buildAsguardOpenAPIDocument` stamps as info.version, pinned to package.json by a test.
export { ASGUARD_NESTJS_VERSION } from "./version";

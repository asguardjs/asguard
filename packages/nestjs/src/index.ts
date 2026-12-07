// The package's public surface: the module, the injectable service, the opt-in operator
// controller, the refusal copy, the three tokens.
export { ASGUARD_ADMIN, ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";
// The admin surface's one normalized context: what the resource controllers inject, plus the
// typed error a pg-only surface throws on a boot without pg.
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
} from "./service";
// The admin surface's DTO classes: bodies the ValidationPipe validates and replies Swagger
// documents. Classes, not interfaces — they have to exist at runtime for both to read.
export { CheckBody, CheckResult, SetModeBody } from "./admin-dto";
// The anchor corpus's DTOs — the bodies the anchor routes validate and the row/reply shapes
// they answer with (`SuspectAnchorDto`, `VerdictSummary` and `AnchorSuggestion` ride inside
// `SuspectsResult`/`PromotePreview`, exported so a consumer can name the parts too).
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
// Not registered by AsguardModule — the consumer adds it to their own `controllers` array,
// behind their own auth.
export { GuardAdminController, type ModeFlip, type ModeFlipResponse } from "./admin-controller";
export { AnchorAdminController } from "./anchor-admin-controller";
// The drift ledger's operator surface — memory-store-native, works on every boot — and the
// pg ledger's read-only observability surface, plus the reply DTOs Swagger documents.
export { DriftAdminController } from "./drift-admin-controller";
export { ObservabilityAdminController } from "./observability-admin-controller";
export {
  DriftEntryDto,
  DriftListResult,
  LedgerRowDto,
  LedgerSummaryDto,
  VerdictRecordDto,
  VerdictsResult,
} from "./admin-dto";
export { AsguardModule, type AsguardModuleOptions } from "./module";

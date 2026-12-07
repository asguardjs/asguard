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
// Not registered by AsguardModule — the consumer adds it to their own `controllers` array,
// behind their own auth.
export {
  GuardAdminController,
  type ModeFlip,
  type ModeFlipResponse,
  type SetModeBody,
} from "./admin-controller";
export { AsguardModule, type AsguardModuleOptions } from "./module";

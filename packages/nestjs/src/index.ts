// The package's public surface: the module, the injectable service, the opt-in operator
// controller, the refusal copy, the two tokens.
export { ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";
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

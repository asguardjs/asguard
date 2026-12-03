// The package's public surface: the module, the injectable service, the refusal copy, the
// two tokens. Nothing else is exported — the umbrella does the work.
export { ASGUARD_OPTIONS, ASGUARD_WIRING } from "./tokens";
export {
  TopicGuardService,
  DEFAULT_REDIRECT_COPY,
  DEFAULT_BLOCK_COPY,
  type AgentStatus,
} from "./service";
export { AsguardModule, type AsguardModuleOptions } from "./module";

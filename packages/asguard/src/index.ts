export { createAsguard, createAsguardFromPorts, createAsguardWiring } from "./create-asguard";
export type {
  AsguardAnchorGroup,
  AsguardCheckInput,
  AsguardGuard,
  AsguardOptions,
  AsguardWiring,
  AsguardWiringResult,
} from "./create-asguard";
// `stores` (AsguardOptions) is typed over core's bundle — re-exported so a consumer can
// type their plugin (e.g. `createPgStores()`) without depending on core directly.
export type { StoresBundle } from "@triptip-org/asguard-core";
// Same rationale for the pack surfaces: `packs` (AsguardOptions) takes core's `AsguardAnchorPack`
// and the composition returns a core `ComposeResult` — re-exported so a consumer can type a pack
// of their own, or compose one standalone, without depending on core directly.
export type { AsguardAnchorPack, ComposeResult } from "@triptip-org/asguard-core";
export { composeAnchors } from "@triptip-org/asguard-core";

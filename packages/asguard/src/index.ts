export { createAsguard, createAsguardFromPorts, createAsguardWiring } from "./create-asguard";
export type {
  AsguardAnchorGroup,
  AsguardCheckInput,
  AsguardGuard,
  AsguardOptions,
  AsguardWiring,
  AsguardWiringResult,
} from "./create-asguard";
// Each re-export below saves a consumer of an adapter surface from depending on core
// (or storage-pg) directly just to type a field.
export type { StoresBundle } from "@triptip-org/asguard-core";       // `stores` (AsguardOptions)
export type { PgDeps } from "@triptip-org/asguard-storage-pg";       // `pgDeps` (AsguardWiringResult)
export type { AsguardAnchorPack, ComposeResult } from "@triptip-org/asguard-core"; // `packs`
export type { DriftRow, GuardMode, Verdict } from "@triptip-org/asguard-core";
export { composeAnchors } from "@triptip-org/asguard-core";
// From the `script-langs` leaf, NOT `./playground`: playground imports storage-pg (and through
// it `pg`, `readline`, `fs`) at import time, so re-exporting it here would load the whole pg
// stack on every root import and break create-asguard's "no `pg`, no pg stack" laziness.
export { scriptLang, envTimeouts } from "./script-langs";

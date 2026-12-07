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
// And `pgDeps` (AsguardWiringResult) is typed over storage-pg's `PgDeps` — re-exported so a
// consumer reading the result's field types it without depending on storage-pg directly.
export type { PgDeps } from "@triptip-org/asguard-storage-pg";
// Same rationale for the pack surfaces: `packs` (AsguardOptions) takes core's `AsguardAnchorPack`
// and the composition returns a core `ComposeResult` — re-exported so a consumer can type a pack
// of their own, or compose one standalone, without depending on core directly.
export type { AsguardAnchorPack, ComposeResult } from "@triptip-org/asguard-core";
// And the verdict-side types the adapters' surfaces name (`GuardMode` on the NestJS admin
// controller and service, `Verdict` on every `check`, `DriftRow` on the drift controller's
// entry projection): same rationale — a consumer of an adapter package types against these
// without depending on core directly.
export type { DriftRow, GuardMode, Verdict } from "@triptip-org/asguard-core";
export { composeAnchors } from "@triptip-org/asguard-core";
// The playground's pure helpers that outlive it: `scriptLang` is the ledger's coarse script
// stamp (any consumer writing its own sink rows wants the same tag), and `envTimeouts` is
// the budget parser behind the playground's ASGUARD_EMBED_MS / ASGUARD_DECISIONS_MS. They
// come from the `script-langs` leaf, NOT from `./playground` — playground imports
// storage-pg (and through it `pg`, `readline`, `fs`) at import time, so a root re-export of
// it would make every root import load the whole pg stack and break create-asguard's
// documented "never passes `pg`, never loads the pg stack" laziness. The leaf imports
// nothing: no edge here reaches playground.ts or storage-pg.
export { scriptLang, envTimeouts } from "./script-langs";

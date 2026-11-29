// The package's public surface: the pgvector text-literal helpers and the storage error.
// Everything a consumer needs to map node-postgres onto core's storage ports — nothing
// else. The stores themselves land in later tasks behind the same slot.

export { AsguardPgError } from "./error";
export { assertUnitVector, toPgVector } from "./serialize";

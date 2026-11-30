/**
 * Typed storage error, shared shape across the asguard storage plugins. Intentionally
 * duplicated per package (15 lines) so each plugin ships standalone — do not extract.
 *
 * Codes, and the only codes: MISSING_CREDENTIALS (package-wide ruling: thrown at
 * construction when no Postgres credentials arrive — loud at boot, never fail-open),
 * DIMENSION_MISMATCH (a stored vector's length disagrees with the configured dimension),
 * NON_UNIT_VECTOR (an embedding is not unit-length within tolerance), PG_UNREACHABLE
 * (the server did not answer — connection, DNS, or timeout), PGVECTOR_MISSING (the
 * `vector` extension is not installed in the target database). The stores never swallow
 * and never retry — they either return a port-shaped result or throw this.
 */
export class AsguardPgError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AsguardPgError";
    this.code = code;
  }
}

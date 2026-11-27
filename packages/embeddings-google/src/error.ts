/**
 * Typed adapter error, shared shape across all four asguard adapters. Intentionally
 * duplicated per package (15 lines) so each adapter ships standalone — do not extract.
 *
 * Codes, and the only codes: EMPTY_CONTENT, UNSUPPORTED_MODALITY, ZERO_VECTOR,
 * MISSING_EMBEDDING, MISSING_CREDENTIALS (adapter-wide ruling: thrown at construction
 * when neither a client nor a credential arrives — loud at boot, never fail-open).
 * Adapters never swallow and never retry — they either return a port-shaped result or
 * throw this.
 */
export class AsguardAdapterError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AsguardAdapterError";
    this.code = code;
  }
}

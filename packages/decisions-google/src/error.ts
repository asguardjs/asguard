/**
 * Typed adapter error, shared shape across all four asguard adapters. Intentionally
 * duplicated per package (15 lines) so each adapter ships standalone — do not extract.
 *
 * Codes, and the only codes: ANSWER_COUNT_MISMATCH (the reply is missing an answer for a
 * question this adapter asked), MALFORMED_ANSWER (an answer carries no numeric `noul` —
 * including a `confidence`-only reply), MALFORMED_INPUT (the turn itself is malformed —
 * v2's attachment shape violations, and v1's refusal of file turns it cannot judge),
 * MISSING_CREDENTIALS (adapter-wide ruling: thrown at construction when neither a client
 * nor a credential arrives — loud at boot, never fail-open). Adapters never swallow and
 * never retry — they either return a port-shaped result or throw this.
 */
export class AsguardAdapterError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AsguardAdapterError";
    this.code = code;
  }
}

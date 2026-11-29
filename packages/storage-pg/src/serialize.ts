import { AsguardPgError } from "./error";

/**
 * pgvector text literals, the one shape the extension accepts for a `vector` column:
 * `[v0,v1,…]` — values comma-joined with no spaces, wrapped in brackets. `fromPgVector`
 * inverts this with strip-brackets → split-comma → `Number`, so nothing here may emit a
 * separator a bare split on `,` would misread.
 *
 * Values print via `shortestFloat32Text` rather than a bare `String(value)`: reading a
 * Float32Array element widens float32 to double, so `String` would emit
 * `"0.10000000149011612"` where `"0.1"` reads back into the very same float32. Shortest
 * round-trippable text keeps the literals readable and stores byte-identical values.
 */

/** Shortest decimal text that parses back into exactly this float32. */
function shortestFloat32Text(x: number): string {
  for (let precision = 1; precision <= 9; precision++) {
    const text = x.toPrecision(precision);
    if (new Float32Array([Number(text)])[0] === x) return String(Number(text));
  }
  return String(x);
}

/** Render a vector as the pgvector text literal Postgres accepts for a `vector` column. */
export function toPgVector(v: Float32Array): string {
  const parts: string[] = new Array(v.length);
  for (let i = 0; i < v.length; i++) parts[i] = shortestFloat32Text(v[i]);
  return `[${parts.join(",")}]`;
}

/**
 * Parse a pgvector text literal — what Postgres hands back for a `vector` column read as
 * text — into the Float32Array `toPgVector` rendered it from: strip the brackets, split on
 * the commas, `Number` each element. Exactly-representable float32 values come back
 * bit-identical; anything else comes back as close as float32 allows.
 */
export function fromPgVector(text: string): Float32Array {
  const values = text
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .split(",")
    .map(Number);
  return new Float32Array(values);
}

/**
 * Reject any vector an embedding provider could hand us that pgvector would score
 * wrongly: non-finite components, the all-zero vector, and anything further than `tol`
 * (default 0.05) from unit length — norm 0.96 passes, 1.06 throws.
 */
export function assertUnitVector(v: Float32Array, tol = 0.05): void {
  let sumOfSquares = 0;
  for (let i = 0; i < v.length; i++) {
    const x = v[i];
    if (!Number.isFinite(x)) {
      throw new AsguardPgError(
        "NON_UNIT_VECTOR",
        `component ${i} is ${x} — a unit vector has finite components only`,
      );
    }
    sumOfSquares += x * x;
  }
  const norm = Math.sqrt(sumOfSquares);
  if (norm === 0) {
    throw new AsguardPgError(
      "NON_UNIT_VECTOR",
      "vector is all-zero (norm 0) — a unit vector is required",
    );
  }
  if (Math.abs(norm - 1) > tol) {
    throw new AsguardPgError(
      "NON_UNIT_VECTOR",
      `vector is not unit-length — norm ${norm} is more than ${tol} from 1`,
    );
  }
}

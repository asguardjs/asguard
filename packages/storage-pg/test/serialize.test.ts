import { describe, it, expect } from "vitest";
import { AsguardPgError } from "../src/error";
import { assertUnitVector, fromPgVector, toPgVector } from "../src/serialize";

describe("fromPgVector", () => {
  it("round-trips toPgVector — value-equals for exactly-representable fixtures, negative included", () => {
    const v = new Float32Array([0.25, 0.5, 0.75, -1.5]);
    expect(Array.from(fromPgVector(toPgVector(v)))).toEqual([0.25, 0.5, 0.75, -1.5]);
  });

  it("parses the literal shape pg hands back — brackets stripped, comma split, Float32Array out", () => {
    const parsed = fromPgVector("[1,-2,3]");
    expect(parsed).toBeInstanceOf(Float32Array);
    expect(Array.from(parsed)).toEqual([1, -2, 3]);
  });
});

describe("toPgVector", () => {
  it("renders a pgvector text literal — values comma-joined, no spaces, inside brackets", () => {
    expect(toPgVector(new Float32Array([0.1, -0.2]))).toBe("[0.1,-0.2]");
  });

  it("renders every dimension", () => {
    expect(toPgVector(new Float32Array([1, 2, 3]))).toBe("[1,2,3]");
  });
});

describe("assertUnitVector", () => {
  it("accepts a normalized vector — norm 1 returns void", () => {
    expect(assertUnitVector(new Float32Array([1 / Math.SQRT2, 1 / Math.SQRT2]))).toBeUndefined();
  });

  it("accepts norm 0.96 — inside the default 1±0.05 tolerance", () => {
    expect(() => assertUnitVector(new Float32Array([0.96, 0]))).not.toThrow();
  });

  it("rejects norm 5 with NON_UNIT_VECTOR and names the computed norm", () => {
    expect(() => assertUnitVector(new Float32Array([3, 4]))).toThrowError(
      expect.objectContaining({ name: "AsguardPgError", code: "NON_UNIT_VECTOR" }),
    );
    try {
      assertUnitVector(new Float32Array([3, 4]));
    } catch (err) {
      expect((err as Error).message).toContain("norm 5");
    }
  });

  it("rejects a non-finite component with NON_UNIT_VECTOR", () => {
    expect(() => assertUnitVector(new Float32Array([NaN, 1]))).toThrowError(
      expect.objectContaining({ name: "AsguardPgError", code: "NON_UNIT_VECTOR" }),
    );
  });

  it("rejects the zero vector with NON_UNIT_VECTOR", () => {
    expect(() => assertUnitVector(new Float32Array([0, 0]))).toThrowError(
      expect.objectContaining({ name: "AsguardPgError", code: "NON_UNIT_VECTOR" }),
    );
  });

  it("rejects norm 1.06 — outside the default 1±0.05 tolerance", () => {
    expect(() => assertUnitVector(new Float32Array([1.06, 0]))).toThrowError(
      expect.objectContaining({ name: "AsguardPgError", code: "NON_UNIT_VECTOR" }),
    );
  });
});

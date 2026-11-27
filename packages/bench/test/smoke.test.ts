import { describe, it, expect } from "vitest";
import * as pkg from "../src/index";

describe("asguard-bench", () => {
  it("exports the bar evaluation entry point", () => {
    // cast: index is an empty placeholder until Tasks 2-8 land exports; keeps typecheck green across the red-TDD window
    expect(typeof (pkg as Record<string, unknown>).evaluateBar).toBe("function");
  });
});

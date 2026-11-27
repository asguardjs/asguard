import { describe, it, expect } from "vitest";
import * as pkg from "../src/index";

describe("asguard-bench", () => {
  it("exports the bar evaluation entry point", () => {
    // src/index.ts re-exports the reporting core, so the named binding typechecks directly
    expect(typeof pkg.evaluateBar).toBe("function");
  });
});

import { describe, it, expect } from "vitest";
import * as core from "../src/index";

describe("asguard-core", () => {
  it("exports the orchestrator factory", () => {
    expect(typeof core.createTopicGuard).toBe("function");
  });
});

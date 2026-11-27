import { describe, it, expect } from "vitest";
import * as pkg from "../src/index";

describe("asguard-embeddings-openai", () => {
  it("exports the embedding factory", () => {
    // cast: index is an empty placeholder until Tasks 2-6 land exports; keeps typecheck green across the red-TDD window
    expect(typeof (pkg as Record<string, unknown>).createOpenAIEmbedding).toBe("function");
  });
});

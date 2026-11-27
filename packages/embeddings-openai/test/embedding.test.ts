import { describe, it, expect, vi } from "vitest";
import { AsguardAdapterError, createOpenAIEmbedding, type OpenAIEmbeddingClient } from "../src/index";

// every test injects a client, so this mock exists to prove the apiKey path is the only
// one that ever reaches the SDK
vi.mock("openai", () => ({ OpenAI: vi.fn() }));

/** Records the params it saw and how many times it was called, then replays `response`. */
function fakeClient(
  response: { data?: { embedding: number[]; index: number }[] },
  capture: { params?: unknown; calls?: number } = {},
): OpenAIEmbeddingClient {
  return {
    embeddings: {
      create: async (params: unknown) => {
        capture.params = params;
        capture.calls = (capture.calls ?? 0) + 1;
        return response;
      },
    },
  };
}

describe("createOpenAIEmbedding", () => {
  it("returns a unit-norm Float32Array and the default modelVersion", async () => {
    // magnitude 5, deliberately non-unit: OpenAI does not normalize upstream, so the
    // norm assertion is the point of this test (Review Focus #3)
    const embedding = createOpenAIEmbedding({
      client: fakeClient({ data: [{ embedding: [3, 4, 0, 0, 0], index: 0 }] }),
    });
    const { vector, modelVersion } = await embedding.embed("best time to visit Greece", { modality: "text" });
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector.length).toBe(5);
    expect(vector[0]).toBeCloseTo(0.6);
    expect(vector[1]).toBeCloseTo(0.8);
    expect(vector[2]).toBe(0);
    expect(Math.abs(Math.hypot(...vector) - 1)).toBeLessThan(1e-6);
    expect(modelVersion).toBe("text-embedding-3-small@1536");
  });

  it("sends model, input and dimensions on the embeddings.create call", async () => {
    const capture: { params?: unknown } = {};
    const embedding = createOpenAIEmbedding({
      client: fakeClient({ data: [{ embedding: [1], index: 0 }] }, capture),
    });
    await embedding.embed("hello there", { modality: "text" });
    expect(capture.params).toEqual({
      model: "text-embedding-3-small",
      input: "hello there",
      dimensions: 1536,
    });
  });

  it("rejects empty and whitespace-only content with EMPTY_CONTENT", async () => {
    const embedding = createOpenAIEmbedding({
      client: fakeClient({ data: [{ embedding: [1], index: 0 }] }),
    });
    await expect(embedding.embed("", { modality: "text" })).rejects.toMatchObject({ code: "EMPTY_CONTENT" });
    await expect(embedding.embed("  ", { modality: "text" })).rejects.toMatchObject({ code: "EMPTY_CONTENT" });
  });

  it("rejects non-text modality with UNSUPPORTED_MODALITY", async () => {
    const capture: { params?: unknown; calls?: number } = {};
    const embedding = createOpenAIEmbedding({
      client: fakeClient({ data: [{ embedding: [1], index: 0 }] }, capture),
    });
    await expect(embedding.embed("x", { modality: "image" })).rejects.toMatchObject({
      code: "UNSUPPORTED_MODALITY",
    });
    expect(capture.calls).toBeUndefined();   // rejected before the client was touched
  });

  it("rejects a zero vector with ZERO_VECTOR", async () => {
    const embedding = createOpenAIEmbedding({
      client: fakeClient({ data: [{ embedding: [0, 0, 0], index: 0 }] }),
    });
    await expect(embedding.embed("x", { modality: "text" })).rejects.toMatchObject({ code: "ZERO_VECTOR" });
  });

  it("rejects a vector carrying a non-finite value with ZERO_VECTOR", async () => {
    // a ±Infinity input makes the norm Infinity, which `!(norm > 0)` lets through — the
    // guard must test finiteness explicitly, or the caller gets a degenerate all-NaN
    // vector instead of the error the normalization contract promises
    const embedding = createOpenAIEmbedding({
      client: fakeClient({ data: [{ embedding: [1, Infinity, 0], index: 0 }] }),
    });
    await expect(embedding.embed("x", { modality: "text" })).rejects.toMatchObject({ code: "ZERO_VECTOR" });
  });

  it("rejects a missing data response with MISSING_EMBEDDING", async () => {
    const embedding = createOpenAIEmbedding({ client: fakeClient({}) });
    await expect(embedding.embed("x", { modality: "text" })).rejects.toMatchObject({
      code: "MISSING_EMBEDDING",
    });
  });

  it("embedMany sends one call with the whole array and returns order-aligned vectors", async () => {
    const capture: { params?: unknown; calls?: number } = {};
    const embedding = createOpenAIEmbedding({
      client: fakeClient({
        data: [{ embedding: [3, 4, 0, 0, 0], index: 0 }, { embedding: [2, 0, 0, 0, 0], index: 1 }],
      }, capture),
    });
    const { vectors, modelVersion } = await embedding.embedMany(["a", "b"]);
    expect(capture.calls).toBe(1);
    expect((capture.params as { input: string[] }).input).toEqual(["a", "b"]);
    expect(vectors.length).toBe(2);
    expect(vectors[0][0]).toBeCloseTo(0.6);        // first input → first response, order preserved
    expect(vectors[0][1]).toBeCloseTo(0.8);
    expect([...vectors[1]]).toEqual([1, 0, 0, 0, 0]);
    expect(Math.abs(Math.hypot(...vectors[0]) - 1)).toBeLessThan(1e-6);
    expect(modelVersion).toBe("text-embedding-3-small@1536");
  });

  it("reflects a dimensions override in modelVersion", async () => {
    const embedding = createOpenAIEmbedding({
      dimensions: 1024,
      client: fakeClient({ data: [{ embedding: [1], index: 0 }] }),
    });
    const { modelVersion } = await embedding.embed("x", { modality: "text" });
    expect(modelVersion).toBe("text-embedding-3-small@1024");
    expect(modelVersion).not.toBe("text-embedding-3-small@1536");
  });

  it("throws MISSING_CREDENTIALS for an empty or whitespace-only apiKey, with no SDK construction", async () => {
    // an empty key (the common `OPENAI_API_KEY=` env misconfiguration) must fail at
    // construction, not later as an opaque upstream 401
    expect(() => createOpenAIEmbedding({ apiKey: "" })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    expect(() => createOpenAIEmbedding({ apiKey: "   " })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { OpenAI } = await import("openai");
    expect(OpenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("uses the injected client even when an apiKey is also set", async () => {
    const capture: { params?: unknown } = {};
    const embedding = createOpenAIEmbedding({
      apiKey: "should-not-be-used",
      client: fakeClient({ data: [{ embedding: [1], index: 0 }] }, capture),
    });
    const { vector } = await embedding.embed("x", { modality: "text" });
    expect([...vector]).toEqual([1]);
    expect(capture.params).toBeDefined();   // the fake saw the call — client won over apiKey
  });

  it("throws AsguardAdapterError instances, not bare Errors", async () => {
    const embedding = createOpenAIEmbedding({ client: fakeClient({}) });
    const err = await embedding.embed("x", { modality: "text" }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(err).toBeInstanceOf(AsguardAdapterError);
    expect(err).toBeInstanceOf(Error);
  });

  it("throws MISSING_CREDENTIALS at construction when neither client nor apiKey is set", async () => {
    // a missing key is a config error: loud at boot, before any embed is attempted
    expect(() => createOpenAIEmbedding({})).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { OpenAI } = await import("openai");
    expect(OpenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });
});

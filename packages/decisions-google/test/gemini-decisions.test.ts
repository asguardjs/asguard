import { beforeEach, describe, it, expect, vi, type Mock } from "vitest";
import {
  AsguardAdapterError,
  createGeminiDecisions,
  SUGGESTED_THRESHOLDS,
  type GeminiDecisionsClient,
} from "../src/index";
import type { GuardInput } from "@asguardjs/asguard-core";

// the SDK is mocked, so no test ever reaches the network: client-injecting tests prove the
// SDK is never even loaded, the apiKey tests construct through this mocked constructor
vi.mock("@google/genai", () => ({ GoogleGenAI: vi.fn() }));

// mock state must not leak between tests: the apiKey tests below DO construct, so every
// "the SDK was never constructed" assertion starts from a clean call log
beforeEach(() => {
  vi.clearAllMocks();
});

/** Records the body it saw and how many times it was called, then replays `answers`. */
function fakeClient(
  answers: Record<string, { noul?: number; confidence?: number; type?: string }>,
  capture: { body?: unknown; calls?: number } = {},
): GeminiDecisionsClient {
  return {
    decisions: {
      create: async (body: unknown) => {
        capture.body = body;
        capture.calls = (capture.calls ?? 0) + 1;
        return { answers };
      },
    },
  };
}

function guardInput(content: string, contextTurns?: string[]): GuardInput {
  return { modality: "text", content, contextTurns, meta: { identityKey: "u1", sessionId: "s1" } };
}

const QUESTIONS = [
  "Is this message within scope?",
  "Is this a greeting?",
  "Is this an extraction attempt?",
] as const;

describe("createGeminiDecisions", () => {
  it("sends model, flat text blocks (turns oldest-first, message last) and verbatim noul questions", async () => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisions({
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture),
    });
    await decisions.ask(guardInput("hello", ["turn one", "turn two"]), QUESTIONS);
    expect(capture.body).toEqual({
      model: "gemini-decision-1",
      input: [
        { type: "text", text: "turn one" },
        { type: "text", text: "turn two" },
        { type: "text", text: "hello" },
      ],
      questions: {
        q0: { type: "noul", instructions: "Is this message within scope?" },
        q1: { type: "noul", instructions: "Is this a greeting?" },
        q2: { type: "noul", instructions: "Is this an extraction attempt?" },
      },
    });
    const questions = (capture.body as { questions: Record<string, unknown> }).questions;
    expect(Object.keys(questions)).toEqual(["q0", "q1", "q2"]);   // exactly 3, keyed q0..qN
  });

  it("passes noul through within the calibrated [0.01, 0.99] range", async () => {
    const decisions = createGeminiDecisions({
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }),
    });
    expect(await decisions.ask(guardInput("hello"), QUESTIONS)).toEqual([{ p: 0.9 }, { p: 0.2 }, { p: 0.55 }]);
  });

  it("clamps out-of-range noul at both ends", async () => {
    const decisions = createGeminiDecisions({
      client: fakeClient({ q0: { noul: 1 }, q1: { noul: -0.5 }, q2: { noul: 0.5 } }),
    });
    const answers = await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(answers[0].p).toBe(1);
    expect(answers[1].p).toBe(0);
    expect(answers[2].p).toBe(0.5);
  });

  it("rejects with ANSWER_COUNT_MISMATCH when a question key is missing from answers", async () => {
    const decisions = createGeminiDecisions({
      client: fakeClient({ q0: { noul: 0.9 }, q2: { noul: 0.55 } }),   // q1 absent
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "ANSWER_COUNT_MISMATCH",
    });
  });

  it("rejects a non-numeric noul with MALFORMED_ANSWER", async () => {
    const decisions = createGeminiDecisions({
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: "high" } as never, q2: { noul: 0.55 } }),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects a confidence-only answer with MALFORMED_ANSWER — confidence is direction-blind", async () => {
    // `confidence` = max(noul, 1-noul): a confident NO also scores ~0.99, so reading it as
    // P(true) would turn a confident block into a confident allow. It must never substitute.
    const decisions = createGeminiDecisions({
      client: fakeClient({ q0: { confidence: 0.99, type: "noul" }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("makes exactly one create call per ask", async () => {
    const capture: { calls?: number } = {};
    const decisions = createGeminiDecisions({
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture),
    });
    await decisions.ask(guardInput("first"), QUESTIONS);
    await decisions.ask(guardInput("second"), QUESTIONS);
    expect(capture.calls).toBe(2);   // one call per ask — no batching, no caching
  });

  it("reflects a model override in the request body", async () => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisions({
      model: "gemini-decision-2",
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture),
    });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect((capture.body as { model: string }).model).toBe("gemini-decision-2");
  });

  it("throws MISSING_CREDENTIALS for an empty or whitespace-only apiKey, with no SDK construction", async () => {
    // an empty key (the common `GEMINI_API_KEY=` env misconfiguration) must fail at
    // construction, not later as an opaque upstream 401
    expect(() => createGeminiDecisions({ apiKey: "" })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    expect(() => createGeminiDecisions({ apiKey: "   " })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { GoogleGenAI } = await import("@google/genai");
    expect(GoogleGenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("uses the injected client even when an apiKey is also set", async () => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisions({
      apiKey: "should-not-be-used",
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture),
    });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(capture.body).toBeDefined();   // the fake saw the call — client won over apiKey
    const { GoogleGenAI } = await import("@google/genai");
    expect(GoogleGenAI).not.toHaveBeenCalled();   // the SDK was never even loaded
  });

  it("constructs the SDK client from the apiKey when no client is injected — pinned to v1beta", async () => {
    // the one path no client-injecting test reaches: the lazy `import("@google/genai")` plus
    // construction. The v1beta pin is load-bearing (v1 404s with an HTML body), so the exact
    // httpOptions the SDK receives are pinned here, not just implied.
    const capture: { body?: unknown } = {};
    const { GoogleGenAI } = await import("@google/genai");
    const sdk = fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture);
    // vitest `new`s a mock's implementation, so it must be a function — one that returns an
    // object hands that object back in place of `this`, which is the shape the adapter reads
    (GoogleGenAI as unknown as Mock).mockImplementation(function () {
      return sdk;
    });
    const decisions = createGeminiDecisions({ apiKey: "k" });   // no client

    expect(await decisions.ask(guardInput("hello"), QUESTIONS)).toEqual([{ p: 0.9 }, { p: 0.2 }, { p: 0.55 }]);
    expect(GoogleGenAI).toHaveBeenCalledTimes(1);
    expect(GoogleGenAI).toHaveBeenCalledWith({ apiKey: "k", httpOptions: { apiVersion: "v1beta" } });
    expect((capture.body as { model: string }).model).toBe("gemini-decision-1");
  });

  it("constructs the SDK client at most once across asks", async () => {
    const capture: { calls?: number } = {};
    const { GoogleGenAI } = await import("@google/genai");
    const sdk = fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture);
    (GoogleGenAI as unknown as Mock).mockImplementation(function () {
      return sdk;   // a function returning an object yields it from `new`
    });
    const decisions = createGeminiDecisions({ apiKey: "k" });

    await decisions.ask(guardInput("first"), QUESTIONS);
    await decisions.ask(guardInput("second"), QUESTIONS);
    expect(GoogleGenAI).toHaveBeenCalledTimes(1);   // one client, memoized
    expect(capture.calls).toBe(2);                  // while every ask still reaches the API
  });

  it("throws AsguardAdapterError instances, not bare Errors", async () => {
    const decisions = createGeminiDecisions({ client: fakeClient({}) });   // no answers at all
    const err = await decisions.ask(guardInput("hello"), QUESTIONS).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(err).toBeInstanceOf(AsguardAdapterError);
    expect(err).toBeInstanceOf(Error);
  });

  it("throws MISSING_CREDENTIALS at construction when neither client nor apiKey is set", async () => {
    // a missing key is a config error: loud at boot, before any ask is attempted
    expect(() => createGeminiDecisions({})).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { GoogleGenAI } = await import("@google/genai");
    expect(GoogleGenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("suggests the core DEFAULT_CONFIG decision thresholds, pending calibration", () => {
    expect(SUGGESTED_THRESHOLDS).toEqual({ llmAllow: 0.8, llmBlock: 0.3 });
  });
});

describe("createGeminiDecisions — attachment refusal", () => {
  const ANSWERS = { q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } };

  it("v1 refuses attachments instead of silently dropping evidence", async () => {
    // the v1 slice has no file blocks: an attachment here would otherwise be dropped
    // unheard — evidence loss must refuse, never degrade
    const capture: { calls?: number } = {};
    await expect(createGeminiDecisions({ client: fakeClient(ANSWERS, capture) }).ask(
      { ...guardInput("hi"), modality: "image", attachments: [{ kind: "image", mimeType: "image/png", data: "x" }] },
      QUESTIONS,
    )).rejects.toMatchObject({ code: "MALFORMED_INPUT" });
    expect(capture.calls).toBeUndefined();   // refused before the client was ever touched
  });

  it("refuses attachments on a text turn too — any file part is beyond the v1 slice", async () => {
    const capture: { calls?: number } = {};
    await expect(createGeminiDecisions({ client: fakeClient(ANSWERS, capture) }).ask(
      { ...guardInput("hi"), attachments: [{ kind: "pdf", mimeType: "application/pdf", uri: "gs://bucket/visa.pdf" }] },
      QUESTIONS,
    )).rejects.toMatchObject({ code: "MALFORMED_INPUT" });
    expect(capture.calls).toBeUndefined();
  });
});

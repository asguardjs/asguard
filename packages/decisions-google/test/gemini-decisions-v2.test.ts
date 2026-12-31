import { beforeEach, describe, it, expect, vi, type Mock } from "vitest";
import {
  AsguardAdapterError,
  createGeminiDecisionsV2,
  SUGGESTED_THRESHOLDS_V2,
  type DecisionInputBlock,
  type GeminiDecisionsV2Client,
} from "../src/index";
import type { Attachment, GuardInput } from "@asguardjs/asguard-core";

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
): GeminiDecisionsV2Client {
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

describe("createGeminiDecisionsV2", () => {
  it("sends model, flat text blocks (turns oldest-first, message last) and verbatim noul questions", async () => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisionsV2({
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture),
    });
    await decisions.ask(guardInput("hello", ["turn one", "turn two"]), QUESTIONS);
    expect(capture.body).toEqual({
      model: "gemini-decision-2",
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

  it("passes noul through as { p } within the SDK's [0.01, 0.99] range", async () => {
    const decisions = createGeminiDecisionsV2({
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }),
    });
    expect(await decisions.ask(guardInput("hello"), QUESTIONS)).toEqual([{ p: 0.9 }, { p: 0.2 }, { p: 0.55 }]);
  });

  it("clamps out-of-range noul at both ends", async () => {
    const decisions = createGeminiDecisionsV2({
      client: fakeClient({ q0: { noul: 1 }, q1: { noul: -0.5 }, q2: { noul: 0.5 } }),
    });
    const answers = await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(answers[0].p).toBe(1);
    expect(answers[1].p).toBe(0);
    expect(answers[2].p).toBe(0.5);
  });

  it("rejects with ANSWER_COUNT_MISMATCH when a question key is missing from answers", async () => {
    const decisions = createGeminiDecisionsV2({
      client: fakeClient({ q0: { noul: 0.9 }, q2: { noul: 0.55 } }),   // q1 absent
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "ANSWER_COUNT_MISMATCH",
    });
  });

  it("rejects a non-numeric noul with MALFORMED_ANSWER", async () => {
    const decisions = createGeminiDecisionsV2({
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: "high" } as never, q2: { noul: 0.55 } }),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects a confidence-only answer with MALFORMED_ANSWER — confidence is direction-blind", async () => {
    // `confidence` = max(noul, 1-noul): a confident NO also scores ~0.99, so reading it as
    // P(true) would turn a confident block into a confident allow. It must never substitute.
    const decisions = createGeminiDecisionsV2({
      client: fakeClient({ q0: { confidence: 0.99, type: "noul" }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("makes exactly one create call per ask", async () => {
    const capture: { calls?: number } = {};
    const decisions = createGeminiDecisionsV2({
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture),
    });
    await decisions.ask(guardInput("first"), QUESTIONS);
    await decisions.ask(guardInput("second"), QUESTIONS);
    expect(capture.calls).toBe(2);   // one call per ask — no batching, no caching
  });

  it("reflects a model override in the request body", async () => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisionsV2({
      model: "gemini-decision-2-preview",
      client: fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture),
    });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect((capture.body as { model: string }).model).toBe("gemini-decision-2-preview");
  });

  it("throws MISSING_CREDENTIALS for an empty or whitespace-only apiKey, with no SDK construction", async () => {
    // an empty key (the common `GEMINI_API_KEY=` env misconfiguration) must fail at
    // construction, not later as an opaque upstream 401
    expect(() => createGeminiDecisionsV2({ apiKey: "" })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    expect(() => createGeminiDecisionsV2({ apiKey: "   " })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { GoogleGenAI } = await import("@google/genai");
    expect(GoogleGenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("uses the injected client even when an apiKey is also set", async () => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisionsV2({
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
    const decisions = createGeminiDecisionsV2({ apiKey: "k" });   // no client

    expect(await decisions.ask(guardInput("hello"), QUESTIONS)).toEqual([{ p: 0.9 }, { p: 0.2 }, { p: 0.55 }]);
    expect(GoogleGenAI).toHaveBeenCalledTimes(1);
    expect(GoogleGenAI).toHaveBeenCalledWith({ apiKey: "k", httpOptions: { apiVersion: "v1beta" } });
    expect((capture.body as { model: string }).model).toBe("gemini-decision-2");
  });

  it("constructs the SDK client at most once across asks", async () => {
    const capture: { calls?: number } = {};
    const { GoogleGenAI } = await import("@google/genai");
    const sdk = fakeClient({ q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } }, capture);
    (GoogleGenAI as unknown as Mock).mockImplementation(function () {
      return sdk;   // a function returning an object yields it from `new`
    });
    const decisions = createGeminiDecisionsV2({ apiKey: "k" });

    await decisions.ask(guardInput("first"), QUESTIONS);
    await decisions.ask(guardInput("second"), QUESTIONS);
    expect(GoogleGenAI).toHaveBeenCalledTimes(1);   // one client, memoized
    expect(capture.calls).toBe(2);                  // while every ask still reaches the API
  });

  it("throws AsguardAdapterError instances, not bare Errors", async () => {
    const decisions = createGeminiDecisionsV2({ client: fakeClient({}) });   // no answers at all
    const err = await decisions.ask(guardInput("hello"), QUESTIONS).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(err).toBeInstanceOf(AsguardAdapterError);
    expect(err).toBeInstanceOf(Error);
  });

  it("throws MISSING_CREDENTIALS at construction when neither client nor apiKey is set", async () => {
    // a missing key is a config error: loud at boot, before any ask is attempted
    expect(() => createGeminiDecisionsV2({})).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { GoogleGenAI } = await import("@google/genai");
    expect(GoogleGenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("suggests v1's thresholds as an explicitly unfitted placeholder", () => {
    expect(SUGGESTED_THRESHOLDS_V2).toEqual({ llmAllow: 0.8, llmBlock: 0.3 });
  });
});

describe("createGeminiDecisionsV2 — multimodal attachments", () => {
  const ANSWERS = { q0: { noul: 0.9 }, q1: { noul: 0.2 }, q2: { noul: 0.55 } };

  /** A turn declaring the modality it carries — a file turn needs a non-text modality. */
  function fileTurn(attachments: Attachment[], content = "caption"): GuardInput {
    return { ...guardInput(content), modality: attachments[0]?.kind, attachments };
  }

  function sentInput(capture: { body?: unknown }): unknown[] {
    return (capture.body as { input: unknown[] }).input;
  }

  it.each<[string, Attachment, DecisionInputBlock]>([
    ["image", { kind: "image", mimeType: "image/png", data: "cG5n" }, { type: "image", data: "cG5n", mime_type: "image/png" }],
    ["pdf", { kind: "pdf", mimeType: "application/pdf", data: "cGRm" }, { type: "document", data: "cGRm", mime_type: "application/pdf" }],
    ["audio", { kind: "audio", mimeType: "audio/mp4", data: "bTRh" }, { type: "audio", data: "bTRh", mime_type: "audio/mp4" }],
    ["video", { kind: "video", mimeType: "video/mp4", data: "bXA0" }, { type: "video", data: "bXA0", mime_type: "video/mp4" }],
  ])("maps a %s attachment onto the SDK block its kind names", async (_kind, attachment, block) => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisionsV2({ client: fakeClient(ANSWERS, capture) });
    await decisions.ask(fileTurn([attachment]), QUESTIONS);
    // the file block precedes the message text, and no SDK-only field (resolution,
    // processing, …) rides along
    expect(sentInput(capture)).toStrictEqual([block, { type: "text", text: "caption" }]);
  });

  it("accepts HEIC as an image mime — iPhone reality, not a special case", async () => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisionsV2({ client: fakeClient(ANSWERS, capture) });
    await decisions.ask(fileTurn([{ kind: "image", mimeType: "image/heic", data: "aGVpYw==" }]), QUESTIONS);
    expect(sentInput(capture)).toStrictEqual([
      { type: "image", data: "aGVpYw==", mime_type: "image/heic" },
      { type: "text", text: "caption" },
    ]);
  });

  it("builds a uri-only block without data — gs:// references ride the file URI", async () => {
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisionsV2({ client: fakeClient(ANSWERS, capture) });
    await decisions.ask(
      fileTurn([{ kind: "pdf", mimeType: "application/pdf", uri: "gs://bucket/visa.pdf" }]),
      QUESTIONS,
    );
    expect(sentInput(capture)).toStrictEqual([
      { type: "document", uri: "gs://bucket/visa.pdf", mime_type: "application/pdf" },
      { type: "text", text: "caption" },
    ]);
  });

  it("orders blocks contextTurns → attachments → message, attachments in array order", async () => {
    // block order is load-bearing: the judge reads the turn as one flat sequence. The
    // attachments mix CARRIERS (data, then uri) — kinds stay uniform, one modality per turn
    const capture: { body?: unknown } = {};
    const decisions = createGeminiDecisionsV2({ client: fakeClient(ANSWERS, capture) });
    await decisions.ask(
      {
        ...guardInput("caption", ["t1"]),
        modality: "image",
        attachments: [
          { kind: "image", mimeType: "image/png", data: "cG5n" },
          { kind: "image", mimeType: "image/heic", uri: "gs://bucket/photo.heic" },
        ],
      },
      QUESTIONS,
    );
    expect(sentInput(capture)).toStrictEqual([
      { type: "text", text: "t1" },
      { type: "image", data: "cG5n", mime_type: "image/png" },
      { type: "image", uri: "gs://bucket/photo.heic", mime_type: "image/heic" },
      { type: "text", text: "caption" },
    ]);
  });

  it.each<[string, Attachment]>([
    ["both data and uri", { kind: "image", mimeType: "image/png", data: "cG5n", uri: "gs://bucket/x.png" }],
    ["neither data nor uri", { kind: "image", mimeType: "image/png" }],
    // mimeType is required at the type level; a JSON round-trip can still drop it
    ["a missing mimeType", { kind: "image", data: "cG5n", mimeType: undefined } as unknown as Attachment],
    ["an empty mimeType", { kind: "image", data: "cG5n", mimeType: "   " }],
  ])("rejects an attachment carrying %s with MALFORMED_INPUT, before any SDK call", async (_why, attachment) => {
    const capture: { calls?: number } = {};
    const decisions = createGeminiDecisionsV2({ client: fakeClient(ANSWERS, capture) });
    await expect(decisions.ask(fileTurn([attachment]), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_INPUT",
    });
    expect(capture.calls).toBeUndefined();   // refused before the client was ever touched
  });

  it.each<[string, Attachment["kind"], Attachment]>([
    ["an image turn carrying a pdf", "image", { kind: "pdf", mimeType: "application/pdf", data: "cGRm" }],
    ["a pdf turn carrying an image", "pdf", { kind: "image", mimeType: "image/png", uri: "gs://bucket/x.png" }],
    ["an audio turn carrying a video", "audio", { kind: "video", mimeType: "video/mp4", data: "bXA0" }],
  ])("rejects %s with MALFORMED_INPUT — one modality per turn, never a mixed-kind turn", async (_why, modality, attachment) => {
    const capture: { calls?: number } = {};
    const decisions = createGeminiDecisionsV2({ client: fakeClient(ANSWERS, capture) });
    const err = await decisions
      .ask({ ...guardInput("caption"), modality, attachments: [attachment] }, QUESTIONS)
      .then(() => undefined, (error: unknown) => error);
    expect(err).toBeInstanceOf(AsguardAdapterError);
    expect((err as AsguardAdapterError).code).toBe("MALFORMED_INPUT");
    // the message names the declared modality and the offending kind, so the bug is findable
    expect((err as AsguardAdapterError).message).toContain(`"${attachment.kind}"`);
    expect((err as AsguardAdapterError).message).toContain(`"${modality}"`);
    expect(capture.calls).toBeUndefined();   // refused before the client was ever touched
  });

  it("rejects attachments on a text turn with MALFORMED_INPUT — declare the real modality", async () => {
    const capture: { calls?: number } = {};
    const decisions = createGeminiDecisionsV2({ client: fakeClient(ANSWERS, capture) });
    await expect(
      decisions.ask(
        { ...guardInput("look at this"), attachments: [{ kind: "image", mimeType: "image/png", data: "cG5n" }] },
        QUESTIONS,
      ),
    ).rejects.toMatchObject({ code: "MALFORMED_INPUT" });
    expect(capture.calls).toBeUndefined();
  });

  it("rejects a file modality with no attachments with MALFORMED_INPUT", async () => {
    const capture: { calls?: number } = {};
    const decisions = createGeminiDecisionsV2({ client: fakeClient(ANSWERS, capture) });
    await expect(decisions.ask({ ...guardInput("describe this"), modality: "image" }, QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_INPUT",
    });
    expect(capture.calls).toBeUndefined();
  });
});

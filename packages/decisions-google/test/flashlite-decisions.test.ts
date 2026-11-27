import { describe, it, expect, vi } from "vitest";
import {
  AsguardAdapterError,
  createFlashLiteDecisions,
  FLASH_LITE_THRESHOLDS,
  type FlashLiteClient,
} from "../src/index";
import type { GuardInput } from "@triptip-org/asguard-core";

// every test injects a client, so this mock exists to prove the apiKey path is the only
// one that ever reaches the SDK
vi.mock("@google/genai", () => ({ GoogleGenAI: vi.fn() }));

type CapturedParams = {
  model?: string;
  contents?: string;
  config?: { temperature?: number; responseMimeType?: string; responseSchema?: unknown };
};

/** Records the params it saw and how many times it was called, then replays `text`. */
function fakeClient(
  text: string | undefined,
  capture: { params?: CapturedParams; calls?: number } = {},
): FlashLiteClient {
  return {
    models: {
      generateContent: async (params) => {
        capture.params = params;
        capture.calls = (capture.calls ?? 0) + 1;
        return { text };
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
] as const;

const OK_REPLY = '{"answers":[{"confidence":0.9},{"confidence":0.15}]}';

// the output contract the adapter pins on the model, mirrored here so a drift on either
// side is caught as a test failure rather than a silently weaker structured-JSON promise
const EXPECTED_SCHEMA = {
  type: "object",
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: { confidence: { type: "number" } },
        required: ["confidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["answers"],
  additionalProperties: false,
};

describe("createFlashLiteDecisions", () => {
  it("sends temp 0, the JSON mime type and the answers schema, with a fully filled prompt", async () => {
    const capture: { params?: CapturedParams } = {};
    const decisions = createFlashLiteDecisions({ client: fakeClient(OK_REPLY, capture) });
    await decisions.ask(guardInput("book me a flight", ["turn one", "turn two"]), QUESTIONS);

    expect(capture.params?.model).toBe("gemini-3.1-flash-lite");
    expect(capture.params?.config?.temperature).toBe(0);
    expect(capture.params?.config?.responseMimeType).toBe("application/json");
    expect(capture.params?.config?.responseSchema).toEqual(EXPECTED_SCHEMA);

    const prompt = capture.params?.contents ?? "";
    expect(prompt).toContain(QUESTIONS[0]);           // verbatim, numbered
    expect(prompt).toContain(QUESTIONS[1]);
    expect(prompt).toContain(`1. ${QUESTIONS[0]}`);
    expect(prompt).toContain(`2. ${QUESTIONS[1]}`);
    expect(prompt).toContain("turn one");
    expect(prompt).toContain("turn two");
    expect(prompt).toContain("book me a flight");
    // turns oldest-first, the current message last
    expect(prompt.indexOf("turn one")).toBeLessThan(prompt.indexOf("turn two"));
    expect(prompt.indexOf("turn two")).toBeLessThan(prompt.indexOf("book me a flight"));
  });

  it("fills the context block with (none) when there are no context turns", async () => {
    const capture: { params?: CapturedParams } = {};
    const decisions = createFlashLiteDecisions({ client: fakeClient(OK_REPLY, capture) });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(capture.params?.contents).toContain("Context (oldest first):\n(none)");
  });

  it("maps the reply's confidences to p in question order", async () => {
    const decisions = createFlashLiteDecisions({ client: fakeClient(OK_REPLY) });
    expect(await decisions.ask(guardInput("hello"), QUESTIONS)).toEqual([{ p: 0.9 }, { p: 0.15 }]);
  });

  it("clamps out-of-range confidence at both ends", async () => {
    const decisions = createFlashLiteDecisions({
      client: fakeClient('{"answers":[{"confidence":1.4},{"confidence":-0.5}]}'),
    });
    const answers = await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(answers[0].p).toBe(1);
    expect(answers[1].p).toBe(0);
  });

  it("rejects with ANSWER_COUNT_MISMATCH when fewer answers arrive than questions", async () => {
    const decisions = createFlashLiteDecisions({ client: fakeClient('{"answers":[{"confidence":0.9}]}') });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "ANSWER_COUNT_MISMATCH",
    });
  });

  it("rejects with ANSWER_COUNT_MISMATCH when more answers arrive than questions", async () => {
    const decisions = createFlashLiteDecisions({
      client: fakeClient('{"answers":[{"confidence":0.9},{"confidence":0.15},{"confidence":0.5}]}'),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "ANSWER_COUNT_MISMATCH",
    });
  });

  it("rejects unparseable reply text with MALFORMED_ANSWER", async () => {
    const decisions = createFlashLiteDecisions({ client: fakeClient("not json") });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects a reply with no text at all with MALFORMED_ANSWER", async () => {
    const decisions = createFlashLiteDecisions({ client: fakeClient(undefined) });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects a null reply text with MALFORMED_ANSWER", async () => {
    // `== null`, not `=== undefined`, on the text rung — parity with the openai judge's
    // null-content rung, so a null that slips past the `string | undefined` slice cannot
    // reach JSON.parse(null) and masquerade as an empty answers array
    const decisions = createFlashLiteDecisions({
      client: {
        models: {
          generateContent: async () => ({ text: null as unknown as string }),
        },
      },
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects a non-numeric confidence with MALFORMED_ANSWER", async () => {
    const decisions = createFlashLiteDecisions({
      client: fakeClient('{"answers":[{"confidence":"high"},{"confidence":0.15}]}'),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects an answer missing its confidence with MALFORMED_ANSWER", async () => {
    const decisions = createFlashLiteDecisions({
      client: fakeClient('{"answers":[{},{"confidence":0.15}]}'),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("makes exactly one generateContent call per ask", async () => {
    const capture: { calls?: number } = {};
    const decisions = createFlashLiteDecisions({ client: fakeClient(OK_REPLY, capture) });
    await decisions.ask(guardInput("first"), QUESTIONS);
    await decisions.ask(guardInput("second"), QUESTIONS);
    expect(capture.calls).toBe(2);   // one call per ask — no batching, no caching
  });

  it("reflects a model override in the request params", async () => {
    const capture: { params?: CapturedParams } = {};
    const decisions = createFlashLiteDecisions({
      model: "gemini-3.1-flash",
      client: fakeClient(OK_REPLY, capture),
    });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(capture.params?.model).toBe("gemini-3.1-flash");
  });

  it("throws MISSING_CREDENTIALS for an empty or whitespace-only apiKey, with no SDK construction", async () => {
    // an empty key (the common `GEMINI_API_KEY=` env misconfiguration) must fail at
    // construction, not later as an opaque upstream 401
    expect(() => createFlashLiteDecisions({ apiKey: "" })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    expect(() => createFlashLiteDecisions({ apiKey: "   " })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { GoogleGenAI } = await import("@google/genai");
    expect(GoogleGenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("uses the injected client even when an apiKey is also set", async () => {
    const capture: { params?: CapturedParams } = {};
    const decisions = createFlashLiteDecisions({
      apiKey: "should-not-be-used",
      client: fakeClient(OK_REPLY, capture),
    });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(capture.params).toBeDefined();   // the fake saw the call — client won over apiKey
    const { GoogleGenAI } = await import("@google/genai");
    expect(GoogleGenAI).not.toHaveBeenCalled();   // the SDK was never even loaded
  });

  it("throws AsguardAdapterError instances, not bare Errors", async () => {
    const decisions = createFlashLiteDecisions({ client: fakeClient("not json") });
    const err = await decisions.ask(guardInput("hello"), QUESTIONS).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(err).toBeInstanceOf(AsguardAdapterError);
    expect(err).toBeInstanceOf(Error);
  });

  it("throws MISSING_CREDENTIALS at construction when neither client nor apiKey is set", async () => {
    // a missing key is a config error: loud at boot, before any ask is attempted
    expect(() => createFlashLiteDecisions({})).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { GoogleGenAI } = await import("@google/genai");
    expect(GoogleGenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("suggests tighter thresholds than the native judge, pending calibration", () => {
    // self-reported confidence skews high: allow-grade YES demands more of it, and a NO is
    // trusted at a lower p than the native judge's calibrated noul would need
    expect(FLASH_LITE_THRESHOLDS).toEqual({ llmAllow: 0.85, llmBlock: 0.2 });
  });
});

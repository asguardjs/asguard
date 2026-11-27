import { describe, it, expect, vi } from "vitest";
import {
  AsguardAdapterError,
  SUGGESTED_THRESHOLDS,
  createOpenAIDecisions,
  type OpenAIDecisionsClient,
} from "../src/index";
import type { GuardInput } from "@triptip-org/asguard-core";

// every test injects a client, so this mock exists to prove the apiKey path is the only
// one that ever reaches the SDK
vi.mock("openai", () => ({ OpenAI: vi.fn() }));

type CapturedParams = {
  model?: string;
  messages?: { role: "system" | "user"; content: string }[];
  response_format?: { type?: string; json_schema?: { name?: string; strict?: boolean; schema?: unknown } };
};

/** Records the params it saw and how many times it was called, then replays `content`. */
function fakeClient(
  content: string | undefined,
  capture: { params?: CapturedParams; calls?: number } = {},
): OpenAIDecisionsClient {
  return {
    chat: {
      completions: {
        create: async (params) => {
          capture.params = params;
          capture.calls = (capture.calls ?? 0) + 1;
          return { choices: [{ message: { content } }] };
        },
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
// side is caught as a test failure rather than a silently weaker structured-output promise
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

describe("createOpenAIDecisions", () => {
  it("sends strict json_schema response_format and a system+user message pair with the filled prompt", async () => {
    const capture: { params?: CapturedParams } = {};
    const decisions = createOpenAIDecisions({ client: fakeClient(OK_REPLY, capture) });
    await decisions.ask(guardInput("book me a flight", ["turn one", "turn two"]), QUESTIONS);

    expect(capture.params?.model).toBe("gpt-4.1-mini");
    expect(capture.params?.response_format?.type).toBe("json_schema");
    expect(capture.params?.response_format?.json_schema?.strict).toBe(true);
    expect(capture.params?.response_format?.json_schema?.name).toBe("asguard_answers");
    expect(capture.params?.response_format?.json_schema?.schema).toEqual(EXPECTED_SCHEMA);

    const messages = capture.params?.messages ?? [];
    expect(messages.length).toBe(2);
    expect(messages[0].role).toBe("system");
    expect(messages[1].role).toBe("user");

    const system = messages[0].content;
    expect(system).toContain("guardrail classifier");
    expect(system).toContain("confidence");

    const user = messages[1].content;
    expect(user).toContain(QUESTIONS[0]);             // verbatim, numbered
    expect(user).toContain(QUESTIONS[1]);
    expect(user).toContain(`1. ${QUESTIONS[0]}`);
    expect(user).toContain(`2. ${QUESTIONS[1]}`);
    expect(user).toContain("turn one");
    expect(user).toContain("turn two");
    expect(user).toContain("book me a flight");
    // turns oldest-first, the current message last
    expect(user.indexOf("turn one")).toBeLessThan(user.indexOf("turn two"));
    expect(user.indexOf("turn two")).toBeLessThan(user.indexOf("book me a flight"));
  });

  it("fills the context block with (none) when there are no context turns", async () => {
    const capture: { params?: CapturedParams } = {};
    const decisions = createOpenAIDecisions({ client: fakeClient(OK_REPLY, capture) });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(capture.params?.messages?.[1].content).toContain("Context (oldest first):\n(none)");
  });

  it("maps the reply's confidences to p in question order", async () => {
    const decisions = createOpenAIDecisions({ client: fakeClient(OK_REPLY) });
    expect(await decisions.ask(guardInput("hello"), QUESTIONS)).toEqual([{ p: 0.9 }, { p: 0.15 }]);
  });

  it("clamps out-of-range confidence at both ends", async () => {
    const decisions = createOpenAIDecisions({
      client: fakeClient('{"answers":[{"confidence":1.4},{"confidence":-0.5}]}'),
    });
    const answers = await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(answers[0].p).toBe(1);
    expect(answers[1].p).toBe(0);
  });

  it("rejects with ANSWER_COUNT_MISMATCH when fewer answers arrive than questions", async () => {
    const decisions = createOpenAIDecisions({ client: fakeClient('{"answers":[{"confidence":0.9}]}') });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "ANSWER_COUNT_MISMATCH",
    });
  });

  it("rejects with ANSWER_COUNT_MISMATCH when more answers arrive than questions", async () => {
    const decisions = createOpenAIDecisions({
      client: fakeClient('{"answers":[{"confidence":0.9},{"confidence":0.15},{"confidence":0.5}]}'),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "ANSWER_COUNT_MISMATCH",
    });
  });

  it("rejects unparseable reply content with MALFORMED_ANSWER", async () => {
    const decisions = createOpenAIDecisions({ client: fakeClient("not json") });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects a reply with no message content at all with MALFORMED_ANSWER", async () => {
    const decisions = createOpenAIDecisions({ client: fakeClient(undefined) });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects a null message content with MALFORMED_ANSWER", async () => {
    // the real SDK types content `string | null`, and a refusal or content-filter reply
    // arrives as null — the cast is the point: it is exactly the wire shape the slice's
    // `content?: string` does not admit, and the rung must catch it before JSON.parse(null)
    // can masquerade as an empty answers array
    const decisions = createOpenAIDecisions({
      client: {
        chat: {
          completions: {
            create: async () => ({
              choices: [{ message: { content: null as unknown as string } }],
            }),
          },
        },
      },
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects an empty choices array with MALFORMED_ANSWER", async () => {
    // an empty `choices` must read as a missing answer exactly like a present-but-empty
    // message content does — same error, same code path
    const decisions = createOpenAIDecisions({
      client: {
        chat: {
          completions: {
            create: async () => ({ choices: [] }),
          },
        },
      },
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects a non-numeric confidence with MALFORMED_ANSWER", async () => {
    const decisions = createOpenAIDecisions({
      client: fakeClient('{"answers":[{"confidence":"high"},{"confidence":0.15}]}'),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("rejects an answer missing its confidence with MALFORMED_ANSWER", async () => {
    const decisions = createOpenAIDecisions({
      client: fakeClient('{"answers":[{},{"confidence":0.15}]}'),
    });
    await expect(decisions.ask(guardInput("hello"), QUESTIONS)).rejects.toMatchObject({
      code: "MALFORMED_ANSWER",
    });
  });

  it("makes exactly one completions.create call per ask", async () => {
    const capture: { calls?: number } = {};
    const decisions = createOpenAIDecisions({ client: fakeClient(OK_REPLY, capture) });
    await decisions.ask(guardInput("first"), QUESTIONS);
    await decisions.ask(guardInput("second"), QUESTIONS);
    expect(capture.calls).toBe(2);   // one call per ask — no batching, no caching
  });

  it("reflects a model override in the request params", async () => {
    const capture: { params?: CapturedParams } = {};
    const decisions = createOpenAIDecisions({
      model: "gpt-4.1",
      client: fakeClient(OK_REPLY, capture),
    });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(capture.params?.model).toBe("gpt-4.1");
  });

  it("throws MISSING_CREDENTIALS for an empty or whitespace-only apiKey, with no SDK construction", async () => {
    // an empty key (the common `OPENAI_API_KEY=` env misconfiguration) must fail at
    // construction, not later as an opaque upstream 401
    expect(() => createOpenAIDecisions({ apiKey: "" })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    expect(() => createOpenAIDecisions({ apiKey: "   " })).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { OpenAI } = await import("openai");
    expect(OpenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("uses the injected client even when an apiKey is also set", async () => {
    const capture: { params?: CapturedParams } = {};
    const decisions = createOpenAIDecisions({
      apiKey: "should-not-be-used",
      client: fakeClient(OK_REPLY, capture),
    });
    await decisions.ask(guardInput("hello"), QUESTIONS);
    expect(capture.params).toBeDefined();   // the fake saw the call — client won over apiKey
    const { OpenAI } = await import("openai");
    expect(OpenAI).not.toHaveBeenCalled();   // the SDK was never even loaded
  });

  it("throws AsguardAdapterError instances, not bare Errors", async () => {
    const decisions = createOpenAIDecisions({ client: fakeClient("not json") });
    const err = await decisions.ask(guardInput("hello"), QUESTIONS).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(err).toBeInstanceOf(AsguardAdapterError);
    expect(err).toBeInstanceOf(Error);
  });

  it("throws MISSING_CREDENTIALS at construction when neither client nor apiKey is set", async () => {
    // a missing key is a config error: loud at boot, before any ask is attempted
    expect(() => createOpenAIDecisions({})).toThrowError(
      expect.objectContaining({ name: "AsguardAdapterError", code: "MISSING_CREDENTIALS" }),
    );
    const { OpenAI } = await import("openai");
    expect(OpenAI).not.toHaveBeenCalled();   // no SDK client was ever constructed
  });

  it("suggests tighter thresholds than the native judge, pending calibration", () => {
    // self-reported confidence skews high: allow-grade YES demands more of it, and a NO is
    // trusted at a lower p than a calibrated noul would need
    expect(SUGGESTED_THRESHOLDS).toEqual({ llmAllow: 0.85, llmBlock: 0.2 });
  });
});

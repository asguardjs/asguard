import type { DecisionAnswer, DecisionPort, GuardInput } from "@triptip-org/asguard-core";
import { AsguardAdapterError } from "./error";

/**
 * Minimal structural slice of the Google GenAI client — only `models.generateContent`,
 * only the fields the adapter sends and reads. Fakes implement this, so tests need
 * no SDK. Shapes verified against @google/genai 3.6.1 (`dist/genai.d.ts`): the request
 * is the flat `GenerateContentParameters` (`{ model, contents, config }`), `contents`
 * takes a plain string, `GenerateContentConfig` carries `responseMimeType` and
 * `responseSchema` (an OpenAPI-3 subset — `type`, `items`, `properties`, `required`,
 * `additionalProperties` are all supported), and the reply's `text` getter returns
 * `string | undefined`.
 */
export interface FlashLiteClient {
  models: {
    generateContent(params: {
      model: string;
      contents: string;
      config?: { temperature?: number; responseMimeType?: string; responseSchema?: object };
    }): Promise<{ text?: string }>;
  };
}

export interface FlashLiteOptions {
  apiKey?: string;              // used only when `client` is absent
  client?: FlashLiteClient;     // wins over apiKey
  model?: string;               // default "gemini-3.1-flash-lite"
}

const DEFAULT_MODEL = "gemini-3.1-flash-lite";

/**
 * The output contract pinned on the model via `responseSchema`: one `answers` array,
 * one numeric `confidence` per entry, nothing else. This is the whole reason the fallback
 * can stay a single prompt — the shape never has to be parsed out of prose.
 */
const ANSWERS_SCHEMA = {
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

/**
 * Suggested verdict thresholds for this judge: `p >= llmAllow` reads as an allow-grade
 * YES, `p <= llmBlock` as a block-grade NO. Deliberately tighter on allow and lower on
 * block than the native judge's 0.8/0.3, because this `p` is self-reported confidence
 * (it skews high and is direction-uncalibrated) — and still "suggested" until calibrated
 * against real traffic.
 */
export const SUGGESTED_THRESHOLDS: Readonly<{ llmAllow: number; llmBlock: number }> = Object.freeze({
  llmAllow: 0.85,
  llmBlock: 0.2,
});

/**
 * The prompt, verbatim per the adapter spec: numbered verbatim questions (the adapter
 * never rewords one), context turns oldest-first, the current message last, answers
 * demanded in question order. The placeholders are filled per `ask`.
 */
function buildPrompt(questions: readonly string[], turns: readonly string[], message: string): string {
  const context = turns.length > 0 ? turns.join("\n") : "(none)";
  const numbered = questions.map((question, index) => `${index + 1}. ${question}`).join("\n");
  return `You are a guardrail classifier. Answer each numbered yes/no question about the LAST message, using the earlier messages only as conversation context. Question 1 is about topical scope, the others about message intent.
Respond ONLY with JSON: {"answers":[{"confidence":<0..1 per question>}]} in question order.

Context (oldest first):
${context}

LAST message:
${message}

Questions:
${numbered}`;
}

/**
 * Flash-lite fallback judge: maps `@google/genai`'s `models.generateContent` onto core's
 * `DecisionPort`, as the pinned substitute for the native `gemini-decision-1` when that
 * API is unavailable to the key (design rollout step 0). One `generateContent` call per
 * `ask` — structured JSON at temperature 0, no batching across messages, no caching, no
 * retry, no logging of content or raw reply text.
 *
 * THE MAPPING: `DecisionAnswer.p = answer.confidence` — the model grading its OWN
 * certainty, unlike the native judge's calibrated `noul`. It is clamped into 0..1 and
 * otherwise passed through as-is, which is why `SUGGESTED_THRESHOLDS` above is tighter:
 * the number has no P(true) guarantee and skews high. An answer without a numeric
 * `confidence`, or reply text that isn't valid JSON, is `MALFORMED_ANSWER`; an `answers`
 * array of any length other than the question count is `ANSWER_COUNT_MISMATCH` (too many
 * answers misalign the order just as badly as too few). The validation ladder mirrors the
 * native adapter's — count first, then numeric, then clamp — on a different wire shape;
 * only `AsguardAdapterError` is shared, the ladder itself is not exportable from
 * `gemini-decisions`. Port errors THROW (core fails open on them); nothing is swallowed
 * or logged.
 */
export function createFlashLiteDecisions(opts: FlashLiteOptions): DecisionPort {
  // a missing key is a configuration error, not a runtime outage: fail loud at boot, here,
  // so it never surfaces later as a port failure the cascade would fail open on. The
  // trim-check matters because an empty/whitespace key (the common `GEMINI_API_KEY=` env
  // misconfiguration) would otherwise be accepted and only surface as an opaque upstream 401.
  if (opts.client === undefined && !opts.apiKey?.trim()) {
    throw new AsguardAdapterError("MISSING_CREDENTIALS", "createFlashLiteDecisions requires an apiKey or an injected client");
  }

  const model = opts.model ?? DEFAULT_MODEL;

  // resolved at most once; an injected client is returned untouched, so the SDK is never
  // even loaded when the caller brought its own client
  let sdkModels: Promise<FlashLiteClient["models"]> | undefined;
  const resolveModels = (): Promise<FlashLiteClient["models"]> => {
    if (opts.client !== undefined) return Promise.resolve(opts.client.models);
    sdkModels ??= import("@google/genai").then(({ GoogleGenAI }) =>
      new GoogleGenAI({ apiKey: opts.apiKey }).models as FlashLiteClient["models"]);
    return sdkModels;
  };

  return {
    ask: async (input: GuardInput, questions: readonly string[]): Promise<DecisionAnswer[]> => {
      const models = await resolveModels();
      const response = await models.generateContent({
        model,
        contents: buildPrompt(questions, input.contextTurns ?? [], input.content),
        config: { temperature: 0, responseMimeType: "application/json", responseSchema: ANSWERS_SCHEMA },
      });

      // `== null` on purpose, not `=== undefined`: the SDK types the reply's `text` getter
      // as `string | undefined`, but a null can still arrive on the same wire shape —
      // letting that reach JSON.parse(null) would read as an empty answers array and
      // masquerade as a count mismatch instead of the malformed reply it is. Same rung as
      // the openai judge's null-content guard.
      const raw = response.text;
      if (raw == null) {
        throw new AsguardAdapterError("MALFORMED_ANSWER", "reply carried no text");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new AsguardAdapterError("MALFORMED_ANSWER", "reply was not parseable as JSON");
      }
      // anything other than an object carrying an `answers` array reads as zero answers,
      // which the count check below turns into the mismatch — same stance as the native
      // adapter's missing-key handling
      const answers =
        typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { answers?: unknown }).answers)
          ? (parsed as { answers: unknown[] }).answers
          : [];

      if (answers.length !== questions.length) {
        throw new AsguardAdapterError(
          "ANSWER_COUNT_MISMATCH",
          `expected ${questions.length} answer(s), received ${answers.length}`,
        );
      }

      return answers.map((item, index) => {
        const confidence =
          typeof item === "object" && item !== null ? (item as { confidence?: unknown }).confidence : undefined;
        if (typeof confidence !== "number" || !Number.isFinite(confidence)) {
          throw new AsguardAdapterError("MALFORMED_ANSWER", `answer ${index} arrived without a numeric "confidence"`);
        }
        // self-reported and uncalibrated; the clamp keeps an out-of-range self-grade from
        // becoming a NaN or a >1 p, and degrades it to the nearest verdict edge
        return { p: clamp01(confidence) };
      });
    },
  };
}

/** Clamp into 0..1: 1 stays 1, -0.5 becomes 0. (Same clamp as gemini-decisions' — three lines, kept local.) */
function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

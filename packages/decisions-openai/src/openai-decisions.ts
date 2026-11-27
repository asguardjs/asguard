import type { DecisionAnswer, DecisionPort, GuardInput } from "@triptip-org/asguard-core";
import { AsguardAdapterError } from "./error";

/**
 * Minimal structural slice of the OpenAI client — only `chat.completions.create`, only the
 * fields the adapter sends and reads. Fakes implement this, so tests need no SDK. Shapes
 * verified against openai 6.49.0 (`resources/chat/completions/completions.d.ts` and
 * `resources/shared.d.ts`): `response_format` accepts `ResponseFormatJSONSchema`
 * (`{ type: "json_schema", json_schema: { name, schema?, strict? } }` — this slice promises
 * the narrower `strict: boolean` / `schema: object` it actually sends), and the reply's
 * `choices` is typed present with `message.content: string | null`; the slice reads `choices`
 * and `message` as optional and pins `content` to `string`, so an absent OR null content
 * (a refusal / content-filter reply) arrives as the same runtime gap — the
 * MALFORMED_ANSWER rung below is what makes those reads safe.
 */
export interface OpenAIDecisionsClient {
  chat: {
    completions: {
      create(params: {
        model: string;
        messages: { role: "system" | "user"; content: string }[];
        response_format?: {
          type: "json_schema";
          json_schema: { name: string; strict: boolean; schema: object };
        };
      }): Promise<{ choices?: { message?: { content?: string } }[] }>;
    };
  };
}

export interface OpenAIDecisionsOptions {
  apiKey?: string;                  // used only when `client` is absent
  client?: OpenAIDecisionsClient;   // wins over apiKey
  model?: string;                   // default "gpt-4.1-mini"
}

const DEFAULT_MODEL = "gpt-4.1-mini";
const SCHEMA_NAME = "asguard_answers";

/**
 * The output contract pinned on the model via strict structured outputs: one `answers`
 * array, one numeric `confidence` per entry, nothing else. Same shape as the flash-lite
 * judge's `ANSWERS_SCHEMA` — and it happens to already satisfy strict mode's rule that
 * every property appears in `required`, so nothing had to be added for OpenAI. Strictness
 * is what keeps the fallback's single validation ladder sufficient here too: the shape
 * never has to be parsed out of prose.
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
 * The two message halves. The system message carries the classifier instructions (the same
 * constant intent as the flash-lite judge's single prompt, split into chat form), the user
 * message the per-`ask` body: numbered verbatim questions (the adapter never rewords one),
 * context turns oldest-first, the current message last, answers demanded in question order.
 */
const SYSTEM_PROMPT = `You are a guardrail classifier. Answer each numbered yes/no question about the LAST message, using the earlier messages only as conversation context. Question 1 is about topical scope, the others about message intent.
Respond ONLY with JSON: {"answers":[{"confidence":<0..1 per question>}]} in question order.`;

function buildUserContent(questions: readonly string[], turns: readonly string[], message: string): string {
  const context = turns.length > 0 ? turns.join("\n") : "(none)";
  const numbered = questions.map((question, index) => `${index + 1}. ${question}`).join("\n");
  return `Context (oldest first):
${context}

LAST message:
${message}

Questions:
${numbered}`;
}

/**
 * OpenAI structured-output judge: maps the `openai` SDK's `chat.completions.create` onto
 * core's `DecisionPort`. One completion call per `ask` at `response_format` strict
 * json_schema — no temperature tuning (the structured-output judge leans on the schema, not
 * on sampling), no batching across messages, no caching, no retry, no logging of content or
 * raw reply text.
 *
 * THE MAPPING: `DecisionAnswer.p = answer.confidence` — the model grading its OWN certainty,
 * unlike the native judge's calibrated `noul`. It is clamped into 0..1 and otherwise passed
 * through as-is, which is why `SUGGESTED_THRESHOLDS` above is tighter: the number has no
 * P(true) guarantee and skews high. An answer without a numeric `confidence`, reply content
 * that isn't valid JSON, or a reply with no `choices[0].message.content` at all (null —
 * refusal or content-filter — and an empty `choices` array included) is `MALFORMED_ANSWER`;
 * an `answers` array of any length other
 * than the question count is `ANSWER_COUNT_MISMATCH` (too many answers misalign the order
 * just as badly as too few). The validation ladder is the flash-lite judge's, line for line,
 * on a different wire shape — the ~30-line duplication across the two decisions packages is
 * deliberate (no shared package in MVP; plan-11 consolidation). Port errors THROW (core
 * fails open on them); nothing is swallowed or logged.
 */
export function createOpenAIDecisions(opts: OpenAIDecisionsOptions): DecisionPort {
  // a missing key is a configuration error, not a runtime outage: fail loud at boot, here,
  // so it never surfaces later as a port failure the cascade would fail open on. The
  // trim-check matters because an empty/whitespace key (the common `OPENAI_API_KEY=` env
  // misconfiguration) would otherwise be accepted and only surface as an opaque upstream 401.
  if (opts.client === undefined && !opts.apiKey?.trim()) {
    throw new AsguardAdapterError("MISSING_CREDENTIALS", "createOpenAIDecisions requires an apiKey or an injected client");
  }

  const model = opts.model ?? DEFAULT_MODEL;

  // resolved at most once; an injected client is returned untouched, so the SDK is never
  // even loaded when the caller brought its own client. `import("openai")` yields the
  // `OpenAI` class as both its default and a named export — the named form is used so the
  // same access path works whether the runtime lands on the SDK's CJS or ESM entry (this
  // package is CommonJS, the SDK ships ESM types).
  let sdkCompletions: Promise<OpenAIDecisionsClient["chat"]["completions"]> | undefined;
  const resolveCompletions = (): Promise<OpenAIDecisionsClient["chat"]["completions"]> => {
    if (opts.client !== undefined) return Promise.resolve(opts.client.chat.completions);
    sdkCompletions ??= import("openai").then(({ OpenAI }) =>
      new OpenAI({ apiKey: opts.apiKey }).chat.completions as OpenAIDecisionsClient["chat"]["completions"]);
    return sdkCompletions;
  };

  return {
    ask: async (input: GuardInput, questions: readonly string[]): Promise<DecisionAnswer[]> => {
      const completions = await resolveCompletions();
      const response = await completions.create({
        model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserContent(questions, input.contextTurns ?? [], input.content) },
        ],
        response_format: { type: "json_schema", json_schema: { name: SCHEMA_NAME, strict: true, schema: ANSWERS_SCHEMA } },
      });

      // `== null` on purpose, not `=== undefined`: the SDK types content as `string | null`,
      // and a refusal or content-filter reply arrives as null — letting that reach
      // JSON.parse(null) would read as an empty answers array and masquerade as a count
      // mismatch instead of the malformed reply it is
      const raw = response.choices?.[0]?.message?.content;
      if (raw == null) {
        throw new AsguardAdapterError("MALFORMED_ANSWER", "reply carried no message content");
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

/** Clamp into 0..1: 1 stays 1, -0.5 becomes 0. (Same clamp as the other judges' — three lines, kept local.) */
function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

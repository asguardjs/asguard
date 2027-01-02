import type { DecisionAnswer, DecisionPort, GuardInput } from "@asguardjs/asguard-core";
import { AsguardAdapterError } from "./error";

/**
 * Minimal structural slice of the Google GenAI client — only `decisions.create`,
 * only the fields the adapter sends and reads. Fakes implement this, so tests need
 * no SDK. Shapes verified against @google/genai 3.6.1 (`dist/genai.d.ts`): the
 * request is the flat `{ model, input, questions }`, `input` is a flat array of
 * `TextContent` blocks (`{ type: "text", text }` — no `role`/`parts`), and the reply
 * carries `answers` keyed by the caller's question ids.
 */
export interface GeminiDecisionsClient {
  decisions: {
    create(body: {
      model: string;
      input: { type: "text"; text: string }[];
      questions: Record<string, { type: "noul"; instructions: string }>;
    }): Promise<{ answers?: Record<string, { noul?: number; confidence?: number; type?: string }> }>;
  };
}

export interface GeminiDecisionsOptions {
  apiKey?: string;                 // used only when `client` is absent
  client?: GeminiDecisionsClient;  // wins over apiKey
  model?: string;                  // default "gemini-decision-1"
}

const DEFAULT_MODEL = "gemini-decision-1";

/**
 * Suggested verdict thresholds for this judge: `p >= llmAllow` reads as an allow-grade
 * YES, `p <= llmBlock` as a block-grade NO. Native `gemini-decision-1` matches core's
 * DEFAULT_CONFIG values, so nothing has to be re-tuned — but they stay "suggested"
 * until the adapter has been calibrated against real traffic.
 */
export const SUGGESTED_THRESHOLDS: Readonly<{ llmAllow: number; llmBlock: number }> = Object.freeze({
  llmAllow: 0.8,
  llmBlock: 0.3,
});

/**
 * Gemini decisions adapter: maps `@google/genai` onto core's `DecisionPort`. One
 * `decisions.create` call per `ask` — no batching across messages, no caching, no retry.
 *
 * THE MAPPING: `DecisionAnswer.p = answer.noul` — the calibrated P(true) the SDK
 * documents in `[0.01, 0.99]`. `answer.confidence` is deliberately ignored: the SDK
 * defines it as `max(noul, 1 - noul)`, so it is direction-blind — a confident NO and a
 * confident YES both score ~0.99, and reading it as P(true) would turn a confident
 * block into a confident allow. An answer without a numeric `noul` (a `confidence`-only
 * reply, or a non-noul answer type) is `MALFORMED_ANSWER`, never a guess.
 *
 * `questions` reach the client verbatim, keyed `q0..qN` — the adapter never rewords a
 * question, since thresholds are calibrated against these exact strings. The reply must
 * carry an answer for every key or the adapter throws `ANSWER_COUNT_MISMATCH`. Port
 * errors THROW (core fails open on them); nothing is swallowed or logged.
 */
export function createGeminiDecisions(opts: GeminiDecisionsOptions): DecisionPort {
  // a missing key is a configuration error, not a runtime outage: fail loud at boot, here,
  // so it never surfaces later as a port failure the cascade would fail open on. The
  // trim-check matters because an empty/whitespace key (the common `GEMINI_API_KEY=` env
  // misconfiguration) would otherwise be accepted and only surface as an opaque upstream 401.
  if (opts.client === undefined && !opts.apiKey?.trim()) {
    throw new AsguardAdapterError("MISSING_CREDENTIALS", "createGeminiDecisions requires an apiKey or an injected client");
  }

  const model = opts.model ?? DEFAULT_MODEL;

  // PINNED to v1beta: the Decisions API exists on v1alpha/v1beta only —
  // genai 3.6.1 defaults AIza clients to v1, where /v1/decisions 404s with
  // an HTML body (found live: the model is listed, the key works, only the
  // surface is missing). The injected-client path bypasses construction, so
  // operators bringing their own client must set the version themselves.
  const httpOptions = { apiVersion: "v1beta" };
  // resolved at most once; an injected client is returned untouched, so the SDK is never
  // even loaded when the caller brought its own client
  let sdkDecisions: Promise<GeminiDecisionsClient["decisions"]> | undefined;
  const resolveDecisions = (): Promise<GeminiDecisionsClient["decisions"]> => {
    if (opts.client !== undefined) return Promise.resolve(opts.client.decisions);
    sdkDecisions ??= import("@google/genai").then(({ GoogleGenAI }) =>
      new GoogleGenAI({ apiKey: opts.apiKey, httpOptions }).decisions as GeminiDecisionsClient["decisions"]);
    return sdkDecisions;
  };

  return {
    ask: async (input: GuardInput, questions: readonly string[]): Promise<DecisionAnswer[]> => {
      // the v1 slice is text-only: an attachment arriving here would be dropped unheard,
      // so refuse before any SDK call — evidence loss must throw, never degrade
      if (input.attachments?.length) {
        throw new AsguardAdapterError(
          "MALFORMED_INPUT",
          "gemini-decision-1 accepts text turns only — attachments need createGeminiDecisionsV2",
        );
      }
      // one flat array of TextContent blocks: the context turns oldest-first, the current
      // message last — the decisions API has no role/parts envelope, only ordered blocks
      const inputBlocks = [
        ...(input.contextTurns ?? []).map((turn) => ({ type: "text" as const, text: turn })),
        { type: "text" as const, text: input.content },
      ];
      const keyed: Record<string, { type: "noul"; instructions: string }> = {};
      questions.forEach((instruction, index) => {
        keyed[`q${index}`] = { type: "noul", instructions: instruction };
      });

      const decisions = await resolveDecisions();
      const response = await decisions.create({ model, input: inputBlocks, questions: keyed });
      const answers = response.answers ?? {};

      const missing = Object.keys(keyed).filter((key) => answers[key] === undefined);
      if (missing.length > 0) {
        throw new AsguardAdapterError(
          "ANSWER_COUNT_MISMATCH",
          `expected ${questions.length} answer(s), missing: ${missing.join(", ")}`,
        );
      }

      return questions.map((_, index) => {
        const key = `q${index}`;
        const raw: unknown = answers[key];
        const noul = typeof raw === "object" && raw !== null ? (raw as { noul?: unknown }).noul : undefined;
        if (typeof noul !== "number" || !Number.isFinite(noul)) {
          throw new AsguardAdapterError("MALFORMED_ANSWER", `answer "${key}" arrived without a numeric "noul"`);
        }
        // the SDK types promise [0.01, 0.99]; the clamp is defense against a drift on that
        // promise, so an out-of-range reply degrades to the nearest verdict edge, not a NaN
        return { p: clamp01(noul) };
      });
    },
  };
}

/** Clamp into 0..1: 1 stays 1, -0.5 becomes 0. Exported for internal reuse — the v2 adapter (gemini-decisions-v2) shares it. */
export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

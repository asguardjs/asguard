import type { Attachment, DecisionAnswer, DecisionPort, GuardInput } from "@asguardjs/asguard-core";
import { AsguardAdapterError } from "./error";
import { clamp01 } from "./gemini-decisions";

/**
 * The v2 input blocks, a structural slice of the SDK's `DecisionInputContent` union —
 * the same flat no-`role`/no-`parts` shape v1 sends, widened to the four file kinds. A
 * pdf rides `document`; the rest keep their own name. Fields the SDK also carries but
 * asguard does not set (`resolution`, `processing`, `channels`, annotations) are absent:
 * media policy stays the API default, and the adapter validates shape, not size.
 */
export type DecisionInputBlock =
  | { type: "text"; text: string }
  | { type: "image"; data?: string; uri?: string; mime_type?: string }
  | { type: "document"; data?: string; uri?: string; mime_type?: string }
  | { type: "audio"; data?: string; uri?: string; mime_type?: string }
  | { type: "video"; data?: string; uri?: string; mime_type?: string };

/**
 * Minimal structural slice of the Google GenAI client, v2 line — only `decisions.create`,
 * only the fields the adapter sends and reads. Widened past v1's text-only slice to the
 * file kinds above, but declared separately so v1 stays untouched. Fakes implement this,
 * so tests need no SDK. Shapes verified against @google/genai 3.6.1 (`dist/genai.d.ts`):
 * the request is the flat `{ model, input, questions }`, `input` is a flat array of
 * `DecisionInputContent` blocks, and the reply carries `answers` keyed by the caller's
 * question ids.
 */
export interface GeminiDecisionsV2Client {
  decisions: {
    create(body: {
      model: string;
      input: DecisionInputBlock[];
      questions: Record<string, { type: "noul"; instructions: string }>;
    }): Promise<{ answers?: Record<string, { noul?: number; confidence?: number; type?: string }> }>;
  };
}

export interface GeminiDecisionsV2Options {
  apiKey?: string;                    // used only when `client` is absent
  client?: GeminiDecisionsV2Client;   // wins over apiKey
  model?: string;                     // default "gemini-decision-2"
}

const DEFAULT_MODEL = "gemini-decision-2";

/** `kind` → the SDK block type: a pdf rides `document`, the rest keep their own name. */
const BLOCK_TYPE_BY_KIND: Record<Attachment["kind"], "image" | "document" | "audio" | "video"> = {
  image: "image",
  pdf: "document",
  audio: "audio",
  video: "video",
};

/**
 * One attachment → one SDK block, in the array order the caller supplied. Validation has
 * already ruled, so exactly one of `data`/`uri` survives — carried verbatim, never guessed.
 */
function attachmentBlock(attachment: Attachment): DecisionInputBlock {
  const type = BLOCK_TYPE_BY_KIND[attachment.kind];
  if (attachment.data !== undefined) return { type, data: attachment.data, mime_type: attachment.mimeType };
  return { type, uri: attachment.uri, mime_type: attachment.mimeType };
}

/**
 * Attachment validation, all of it `MALFORMED_INPUT`: the turn's declared modality must
 * match every attachment's kind, and each attachment needs a mime plus exactly one of
 * `data`/`uri`. A malformed turn is a consumer bug, so it fails loud before any SDK call
 * — the judge never sees evidence the adapter cannot vouch for. Returns the attachments.
 */
function validatedAttachments(input: GuardInput): Attachment[] {
  const attachments = input.attachments ?? [];
  if (attachments.length > 0 && input.modality === "text") {
    throw new AsguardAdapterError(
      "MALFORMED_INPUT",
      'attachments on a "text" turn — declare the real modality ("image" | "pdf" | "audio" | "video")',
    );
  }
  if (attachments.length === 0 && input.modality !== "text") {
    throw new AsguardAdapterError("MALFORMED_INPUT", `modality "${input.modality}" without attachments — a file turn needs the file it declares`);
  }
  for (const [index, attachment] of attachments.entries()) {
    // a turn declares ONE modality: an attachment of another kind is a consumer bug, not a
    // mixed-media turn — "mixed" attachments differ only in their carrier (data/uri)
    if (attachment.kind !== input.modality) {
      throw new AsguardAdapterError(
        "MALFORMED_INPUT",
        `attachment ${index} is "${attachment.kind}", but the turn declares "${input.modality}" — every attachment must match the declared modality`,
      );
    }
    // a whitespace-only mime is the common copy/paste bug — same trim-check as the apiKey
    if (!attachment.mimeType?.trim()) {
      throw new AsguardAdapterError("MALFORMED_INPUT", `attachment ${index} has no usable mimeType`);
    }
    if (attachment.data !== undefined && attachment.uri !== undefined) {
      throw new AsguardAdapterError("MALFORMED_INPUT", `attachment ${index} carries both data and uri — exactly one`);
    }
    if (attachment.data === undefined && attachment.uri === undefined) {
      throw new AsguardAdapterError("MALFORMED_INPUT", `attachment ${index} carries neither data nor uri — exactly one`);
    }
  }
  return attachments;
}

/**
 * Suggested verdict thresholds for the v2 judge: `p >= llmAllow` reads as an allow-grade
 * YES, `p <= llmBlock` as a block-grade NO. These copy v1's values but are an unfitted
 * placeholder until the first paired-verdict re-fit — decision-2's score distribution has
 * not been calibrated against real traffic, so nothing downstream may treat them as fitted.
 */
export const SUGGESTED_THRESHOLDS_V2: Readonly<{ llmAllow: number; llmBlock: number }> = Object.freeze({
  llmAllow: 0.8,
  llmBlock: 0.3,
});

/**
 * Gemini decisions adapter, v2 line: maps `@google/genai` onto core's `DecisionPort` for
 * the `gemini-decision-2` judge. Ships BESIDE the v1 adapter (`createGeminiDecisions`) —
 * v1's behavior stays byte-identical. One `decisions.create` call per `ask` — no batching
 * across messages, no caching, no retry.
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
 *
 * Multimodal turns (core's `attachments`) become the SDK's file blocks — context turns,
 * then attachments, then the message — after shape validation that throws
 * `MALFORMED_INPUT` before any call. v1 (`createGeminiDecisions`) refuses attachments
 * outright: its slice stays text-only.
 */
export function createGeminiDecisionsV2(opts: GeminiDecisionsV2Options): DecisionPort {
  // a missing key is a configuration error, not a runtime outage: fail loud at boot, here,
  // so it never surfaces later as a port failure the cascade would fail open on. The
  // trim-check matters because an empty/whitespace key (the common `GEMINI_API_KEY=` env
  // misconfiguration) would otherwise be accepted and only surface as an opaque upstream 401.
  if (opts.client === undefined && !opts.apiKey?.trim()) {
    throw new AsguardAdapterError("MISSING_CREDENTIALS", "createGeminiDecisionsV2 requires an apiKey or an injected client");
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
  let sdkDecisions: Promise<GeminiDecisionsV2Client["decisions"]> | undefined;
  const resolveDecisions = (): Promise<GeminiDecisionsV2Client["decisions"]> => {
    if (opts.client !== undefined) return Promise.resolve(opts.client.decisions);
    sdkDecisions ??= import("@google/genai").then(({ GoogleGenAI }) =>
      new GoogleGenAI({ apiKey: opts.apiKey, httpOptions }).decisions as GeminiDecisionsV2Client["decisions"]);
    return sdkDecisions;
  };

  return {
    ask: async (input: GuardInput, questions: readonly string[]): Promise<DecisionAnswer[]> => {
      // validation precedes the SDK call: the client is never handed a turn the adapter
      // could not vouch for
      const attachments = validatedAttachments(input);
      // one flat array of DecisionInputContent blocks: the context turns oldest-first, then
      // the attachments in array order, the current message last — the decisions API has no
      // role/parts envelope, only ordered blocks
      const inputBlocks: DecisionInputBlock[] = [
        ...(input.contextTurns ?? []).map((turn) => ({ type: "text" as const, text: turn })),
        ...attachments.map(attachmentBlock),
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

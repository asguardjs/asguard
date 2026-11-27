import type { EmbeddingPort, Modality } from "@triptip-org/asguard-core";
import { AsguardAdapterError } from "./error";

/**
 * Minimal structural slice of the OpenAI client — only `embeddings.create`, only the
 * fields the adapter sends and reads. Fakes implement this, so tests need no SDK. The
 * real `OpenAI` client satisfies it: openai 6.49.0 types `data` and each entry's
 * `embedding` as required, and this slice widens both to optional — the runtime `?? []`
 * defense exists because a malformed wire entry can still lack an embedding, and it
 * normalizes that gap to a MISSING_EMBEDDING throw rather than trusting the reply.
 */
export interface OpenAIEmbeddingClient {
  embeddings: {
    create(params: {
      model: string;
      input: string | string[];
      dimensions?: number;
    }): Promise<{ data?: { embedding: number[]; index: number }[] }>;
  };
}

export interface OpenAIEmbeddingOptions {
  apiKey?: string;               // used only when `client` is absent
  client?: OpenAIEmbeddingClient; // wins over apiKey
  model?: string;                // default "text-embedding-3-small"
  dimensions?: number;           // default 1536
}

const DEFAULT_MODEL = "text-embedding-3-small";
const DEFAULT_DIMENSIONS = 1536;

/**
 * OpenAI embedding adapter: maps the `openai` SDK onto core's `EmbeddingPort`, plus a
 * native-batch `embedMany` for corpus seeding. Unlike Gemini, OpenAI does not unit-normalize
 * its vectors upstream — every returned vector is L2-normalized here into a `Float32Array`,
 * so downstream cosine math is comparable across providers and needs no per-call
 * re-normalizing.
 *
 * `modelVersion` is the encoder's identity — `` `${model}@${dims}` `` from the *resolved*
 * options (never a floating model name), so a cached verdict or an anchor row records
 * exactly which encoder produced it. There is no taskType on this side of the wire, so the
 * identity is shorter than the Gemini adapter's — a dimensions change still reads as a new
 * encoder.
 *
 * Injected `client` wins over `apiKey`; when only `apiKey` is set the SDK is constructed
 * lazily on first use (and via dynamic `import()`, since this package is CommonJS and the
 * SDK ships ESM types). `import("openai")` yields the `OpenAI` class as its default export
 * and as a named export — the named form is used here so the same access path works whether
 * the runtime lands on the SDK's CJS or ESM entry. No retries, no swallowing, no logging of
 * content — the adapter returns a result or throws `AsguardAdapterError`.
 */
export function createOpenAIEmbedding(
  opts: OpenAIEmbeddingOptions,
): EmbeddingPort & { embedMany(contents: string[]): Promise<{ vectors: Float32Array[]; modelVersion: string }> } {
  // a missing key is a configuration error, not a runtime outage: fail loud at boot, here,
  // so it never surfaces later as a port failure the cascade would fail open on. The
  // trim-check matters because an empty/whitespace key (the common `OPENAI_API_KEY=` env
  // misconfiguration) would otherwise be accepted and only surface as an opaque upstream 401.
  if (opts.client === undefined && !opts.apiKey?.trim()) {
    throw new AsguardAdapterError("MISSING_CREDENTIALS", "createOpenAIEmbedding requires an apiKey or an injected client");
  }

  const model = opts.model ?? DEFAULT_MODEL;
  const dimensions = opts.dimensions ?? DEFAULT_DIMENSIONS;
  const modelVersion = `${model}@${dimensions}`;

  // resolved at most once; an injected client is returned untouched, so the SDK is never
  // even loaded when the caller brought its own client
  let sdkEmbeddings: Promise<OpenAIEmbeddingClient["embeddings"]> | undefined;
  const resolveEmbeddings = (): Promise<OpenAIEmbeddingClient["embeddings"]> => {
    if (opts.client !== undefined) return Promise.resolve(opts.client.embeddings);
    sdkEmbeddings ??= import("openai").then(({ OpenAI }) =>
      new OpenAI({ apiKey: opts.apiKey }).embeddings as OpenAIEmbeddingClient["embeddings"]);
    return sdkEmbeddings;
  };

  // `input` reaches the client verbatim: one string for a single embed, the whole
  // array for a batch (one create call — the API replies in input order)
  const embedBatch = async (input: string | string[], modality: Modality): Promise<Float32Array[]> => {
    const list = Array.isArray(input) ? input : [input];
    for (const content of list) {
      if (content.trim().length === 0) {
        throw new AsguardAdapterError("EMPTY_CONTENT", "cannot embed empty or whitespace-only content");
      }
    }
    if (modality !== "text") {
      throw new AsguardAdapterError("UNSUPPORTED_MODALITY", `openai embeddings support only "text", got "${modality}"`);
    }

    const embeddings = await resolveEmbeddings();
    const response = await embeddings.create({ model, input, dimensions });
    const data = response.data ?? [];
    if (data.length !== list.length) {
      throw new AsguardAdapterError(
        "MISSING_EMBEDDING",
        `expected ${list.length} embedding(s), received ${data.length}`,
      );
    }
    // a present-but-empty embedding array is still a missing embedding, hence the `?? []`
    // before normalization — normalize throws MISSING_EMBEDDING on it rather than trusting
    // a zero-length vector
    return data.map((entry) => normalize(entry.embedding ?? []));
  };

  return {
    embed: async (content, { modality }) => ({ vector: (await embedBatch(content, modality))[0], modelVersion }),
    embedMany: async (contents) => ({ vectors: await embedBatch(contents, "text"), modelVersion }),
  };
}

/** L2-normalize into a new Float32Array; a zero (or non-finite) norm throws, never NaN. */
function normalize(values: number[]): Float32Array {
  if (values.length === 0) {
    throw new AsguardAdapterError("MISSING_EMBEDDING", "embedding arrived without values");
  }
  let sumSquares = 0;
  for (const value of values) sumSquares += value * value;
  const norm = Math.sqrt(sumSquares);
  // a zero or non-finite norm throws: `!(norm > 0)` alone would wave Infinity through (a
  // ±Infinity input value squares up to an Infinity norm) and hand back a degenerate vector
  if (!Number.isFinite(norm) || norm <= 0) {
    throw new AsguardAdapterError("ZERO_VECTOR", "embedding has a zero or non-finite norm — cannot normalize");
  }
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i] / norm;
  return out;
}

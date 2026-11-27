import type { EmbeddingPort, Modality } from "@triptip-org/asguard-core";
import { AsguardAdapterError } from "./error";

/**
 * Minimal structural slice of the Google GenAI client — only `models.embedContent`,
 * only the fields the adapter sends and reads. Fakes implement this, so tests need
 * no SDK. The real `GoogleGenAI` client satisfies it (its `values` field is typed
 * optional where this slice promises it present; the MISSING_EMBEDDING validation
 * makes the narrower promise safe).
 */
export interface GeminiEmbeddingClient {
  models: {
    embedContent(params: {
      model: string;
      contents: string | string[];
      config?: { taskType?: string; outputDimensionality?: number };
    }): Promise<{ embeddings?: { values: number[] }[] }>;
  };
}

export interface GeminiEmbeddingOptions {
  apiKey?: string;                  // used only when `client` is absent
  client?: GeminiEmbeddingClient;   // wins over apiKey
  model?: string;                   // default "gemini-embedding-001"
  outputDimensionality?: number;    // default 768
  taskType?: string;                // default "CLASSIFICATION"
}

const DEFAULT_MODEL = "gemini-embedding-001";
const DEFAULT_DIMENSIONALITY = 768;
const DEFAULT_TASK_TYPE = "CLASSIFICATION";

/**
 * Gemini embedding adapter: maps `@google/genai` onto core's `EmbeddingPort`, plus a
 * native-batch `embedMany` for corpus seeding. Every returned vector is L2-normalized
 * into a `Float32Array`, so downstream cosine math needs no per-call re-normalizing.
 *
 * `modelVersion` is the encoder's identity — `` `${model}@${dims}/${taskType}` `` from the
 * *resolved* options (never a floating model name), so a cached verdict or an anchor row
 * records exactly which encoder produced it and a dims/task change reads as a new encoder.
 *
 * Injected `client` wins over `apiKey`; when only `apiKey` is set the SDK is constructed
 * lazily on first use (and via dynamic `import()`, since this package is CommonJS and the
 * SDK ships ESM types). No retries, no swallowing, no logging of content — the adapter
 * returns a result or throws `AsguardAdapterError`.
 */
export function createGeminiEmbedding(
  opts: GeminiEmbeddingOptions,
): EmbeddingPort & { embedMany(contents: string[]): Promise<{ vectors: Float32Array[]; modelVersion: string }> } {
  // a missing key is a configuration error, not a runtime outage: fail loud at boot, here,
  // so it never surfaces later as a port failure the cascade would fail open on. The
  // trim-check matters because an empty/whitespace key (the common `GEMINI_API_KEY=` env
  // misconfiguration) would otherwise be accepted and only surface as an opaque upstream 401.
  if (opts.client === undefined && !opts.apiKey?.trim()) {
    throw new AsguardAdapterError("MISSING_CREDENTIALS", "createGeminiEmbedding requires an apiKey or an injected client");
  }

  const model = opts.model ?? DEFAULT_MODEL;
  const outputDimensionality = opts.outputDimensionality ?? DEFAULT_DIMENSIONALITY;
  const taskType = opts.taskType ?? DEFAULT_TASK_TYPE;
  const modelVersion = `${model}@${outputDimensionality}/${taskType}`;

  // resolved at most once; an injected client is returned untouched, so the SDK is never
  // even loaded when the caller brought its own client
  let sdkModels: Promise<GeminiEmbeddingClient["models"]> | undefined;
  const resolveModels = (): Promise<GeminiEmbeddingClient["models"]> => {
    if (opts.client !== undefined) return Promise.resolve(opts.client.models);
    sdkModels ??= import("@google/genai").then(({ GoogleGenAI }) =>
      new GoogleGenAI({ apiKey: opts.apiKey }).models as GeminiEmbeddingClient["models"]);
    return sdkModels;
  };

  // `contents` reaches the client verbatim: one string for a single embed, the whole
  // array for a batch (one embedContent call — genai replies in input order)
  const embedBatch = async (contents: string | string[], modality: Modality): Promise<Float32Array[]> => {
    const list = Array.isArray(contents) ? contents : [contents];
    for (const content of list) {
      if (content.trim().length === 0) {
        throw new AsguardAdapterError("EMPTY_CONTENT", "cannot embed empty or whitespace-only content");
      }
    }
    if (modality !== "text") {
      throw new AsguardAdapterError("UNSUPPORTED_MODALITY", `gemini embeddings support only "text", got "${modality}"`);
    }

    const models = await resolveModels();
    const response = await models.embedContent({
      model,
      contents,
      config: { taskType, outputDimensionality },
    });
    const embeddings = response.embeddings ?? [];
    if (embeddings.length !== list.length) {
      throw new AsguardAdapterError(
        "MISSING_EMBEDDING",
        `expected ${list.length} embedding(s), received ${embeddings.length}`,
      );
    }
    // genai leaves `values` optional in its types; a present-but-empty values array is
    // still a missing embedding, hence the `?? []` before the length check
    return embeddings.map((embedding) => normalize(embedding.values ?? []));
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

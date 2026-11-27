// The package's public surface: the Gemini embedding factory, the options and the
// structural client slice it is written against, and the adapter error. Everything
// a consumer needs to map @google/genai onto core's EmbeddingPort — nothing else.

export {
  createGeminiEmbedding,
  type GeminiEmbeddingClient,
  type GeminiEmbeddingOptions,
} from "./gemini-embedding";
export { AsguardAdapterError } from "./error";

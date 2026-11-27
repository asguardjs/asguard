// The package's public surface: the OpenAI embedding factory, the options and the
// structural client slice it is written against, and the adapter error. Everything
// a consumer needs to map the openai SDK onto core's EmbeddingPort — nothing else.

export {
  createOpenAIEmbedding,
  type OpenAIEmbeddingClient,
  type OpenAIEmbeddingOptions,
} from "./openai-embedding";
export { AsguardAdapterError } from "./error";

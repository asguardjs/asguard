// The package's public surface: the Gemini decisions factory, the options and the
// structural client slice it is written against, the suggested verdict thresholds,
// and the adapter error. Everything a consumer needs to map @google/genai onto core's
// DecisionPort — nothing else.

export {
  SUGGESTED_THRESHOLDS,
  createGeminiDecisions,
  type GeminiDecisionsClient,
  type GeminiDecisionsOptions,
} from "./gemini-decisions";
export { AsguardAdapterError } from "./error";

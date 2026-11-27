// The package's public surface: the native `gemini-decision-1` judge, with its options and
// structural client slice, the suggested verdict thresholds, and the adapter error.
// Everything a consumer needs to map @google/genai onto core's DecisionPort — nothing else.
// Need a different judge? Any `DecisionPort` fits the same slot — see `decisions-openai`.

export {
  SUGGESTED_THRESHOLDS,
  createGeminiDecisions,
  type GeminiDecisionsClient,
  type GeminiDecisionsOptions,
} from "./gemini-decisions";
export { AsguardAdapterError } from "./error";

// The package's public surface: the native `gemini-decision-1` judge, with its options and
// structural client slice, the suggested verdict thresholds, and the adapter error — plus
// the `gemini-decision-2` line beside it (its own factory, options, client slice, and
// provisional thresholds). Everything a consumer needs to map @google/genai onto core's
// DecisionPort — nothing else. Need a different judge? Any `DecisionPort` fits the same
// slot — see `decisions-openai`.

export {
  SUGGESTED_THRESHOLDS,
  createGeminiDecisions,
  type GeminiDecisionsClient,
  type GeminiDecisionsOptions,
} from "./gemini-decisions";
export {
  SUGGESTED_THRESHOLDS_V2,
  createGeminiDecisionsV2,
  type DecisionInputBlock,
  type GeminiDecisionsV2Client,
  type GeminiDecisionsV2Options,
} from "./gemini-decisions-v2";
export { AsguardAdapterError } from "./error";

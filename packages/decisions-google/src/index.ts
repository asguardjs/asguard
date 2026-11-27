// The package's public surface: both Gemini judges — the native `gemini-decision-1` one and
// the flash-lite fallback — each with their options and structural client slice, the
// suggested verdict thresholds, and the adapter error. Everything a consumer needs to map
// @google/genai onto core's DecisionPort — nothing else. Both judges sit behind the same
// port, so switching between them is a constructor argument, not a refactor.

export {
  SUGGESTED_THRESHOLDS,
  createGeminiDecisions,
  type GeminiDecisionsClient,
  type GeminiDecisionsOptions,
} from "./gemini-decisions";
// the fallback judge's thresholds carry a qualifying name at the package surface — the
// native judge already owns the unqualified `SUGGESTED_THRESHOLDS`, and one identifier
// can't be exported twice
export {
  SUGGESTED_THRESHOLDS as FLASH_LITE_THRESHOLDS,
  createFlashLiteDecisions,
  type FlashLiteClient,
  type FlashLiteOptions,
} from "./flashlite-decisions";
export { AsguardAdapterError } from "./error";

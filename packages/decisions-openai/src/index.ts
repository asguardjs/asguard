// The package's public surface: the OpenAI structured-output judge behind core's
// DecisionPort, its options and structural client slice, the suggested verdict thresholds,
// and the adapter error. Everything a consumer needs to map the openai SDK onto
// DecisionPort — nothing else.

export {
  SUGGESTED_THRESHOLDS,
  createOpenAIDecisions,
  type OpenAIDecisionsClient,
  type OpenAIDecisionsOptions,
} from "./openai-decisions";
export { AsguardAdapterError } from "./error";

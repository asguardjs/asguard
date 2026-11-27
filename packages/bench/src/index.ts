/**
 * The bench package's public surface: the corpus types/validation/split (Task 2), the
 * statistics (Task 4), the τ calibration (Task 5), and the reporting core (Task 8) —
 * types in, pure functions out. The two arms and the runner stay internal: they are the
 * live measurement paths and carry provider SDKs.
 */
export * from "./types";
export * from "./corpus";
export * from "./stats";
export * from "./calibrate";
export {
  BAR_FPR_MAX,
  BAR_LATENCY_DIVISOR,
  PIVOT_NOTE,
  armReport,
  asguardCostUsd,
  computeArmReport,
  estimateTokens,
  evaluateBar,
  openaiCostUsd,
  renderReport,
  type ArmName,
  type ArmPrices,
  type ArmReport,
  type ArmReportArgs,
  type ArmReportOpts,
  type ArmRow,
  type BarVerdict,
  type ReportInput,
} from "./report";

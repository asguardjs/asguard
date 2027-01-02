import type { JudgePairRow } from "@asguardjs/asguard-storage-pg";
import type { JudgePairSample } from "./judge-calibrate";

/**
 * The ledger-to-fit bridge: `judgePairRows` reads, these two pure functions label, and the label
 * of record is the decisions leg's own band — under shadow a deflection stores `action='allow'`,
 * so a literal-action fit would see zero redirects. No DB access here: the query is the caller's.
 */

/** What a pair row means to the fit: the two classes, the carve-out cohort, and everything else. */
export type JudgeRowLabel = "allow" | "redirect" | "carveout" | "excluded";

/**
 * Labels one row by rules applied in a fixed order — each earlier rule can exclude a row a later
 * one would have labeled. The exclusions: no v2 twin; not text (multimodal rows are the
 * follow-on's distribution); an effective block; the fail-open shape; then the leg's own rules.
 */
export function labelJudgeRow(row: JudgePairRow): JudgeRowLabel {
  if (row.v2P == null) return "excluded"; // loose: a JS caller may omit the field entirely
  if (row.modality !== "text") return "excluded";
  if (row.action === "block") return "excluded";
  if (row.confidence === 0 && row.flagged) return "excluded";
  if (row.leg === "decisions") {
    if (row.decisionsBand === "allow") return "allow";
    if (row.decisionsBand === "redirect") return "redirect";
    // The carve-out: the leg abstained and the turn went through anyway.
    if (row.decisionsBand === "abstain" && row.action === "allow") return "carveout";
    return "excluded";
  }
  if (row.leg === "embed-text") {
    if (row.action === "allow") return "allow";
    if (row.action === "redirect") return "redirect";
    return "excluded";
  }
  return "excluded";
}

/**
 * The fit's input: only rows a threshold can be fit from, in the order handed in (`fitJudge`
 * sorts by `ts` itself). Carve-outs and exclusions are dropped, and `ts` becomes epoch ms —
 * `JudgePairSample` is a number-shaped record, not a Date-shaped one.
 */
export function fitSamplesFromRows(rows: JudgePairRow[]): JudgePairSample[] {
  const samples: JudgePairSample[] = [];
  for (const row of rows) {
    const p = row.v2P;
    if (p === null) continue; // no v2 twin, no probability — labeling rule 1
    const label = labelJudgeRow(row);
    if (label === "allow" || label === "redirect") samples.push({ ts: row.ts.getTime(), label, p });
  }
  return samples;
}

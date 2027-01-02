import { describe, expect, it } from "vitest";
import type { JudgePairRow } from "@asguardjs/asguard-storage-pg";
import { fitJudge } from "../src/judge-calibrate";
import { fitSamplesFromRows, labelJudgeRow } from "../src/judge-rows";

/** A text decisions row that the labeler would call "allow" — every case below overrides it. */
function row(overrides: Partial<JudgePairRow> = {}): JudgePairRow {
  return {
    ts: new Date(1_000),
    agent: "pair/agent",
    modality: "text",
    action: "allow",
    leg: "decisions",
    flagged: false,
    confidence: 0.9,
    decisionsBand: "allow",
    v2P: 0.5,
    ...overrides,
  };
}

describe("labelJudgeRow — the decisions leg reads its band", () => {
  // Review-Focus-2: under shadow a deflection stores action `allow` with its intent in
  // original_action. The query reports the EFFECTIVE action, but the decisions leg's own band is
  // the label of record — a literal-action read would fit zero redirects.
  it("labels a shadow-rewritten redirect by its original intent", () => {
    expect(labelJudgeRow({ ts: new Date(0), agent: "a", modality: "text",
      action: "allow", leg: "decisions", flagged: true, confidence: 0.9,
      decisionsBand: "redirect", v2P: 0.1 })).toBe("redirect");
  });

  it("band allow reads allow and band redirect reads redirect", () => {
    expect(labelJudgeRow(row({ decisionsBand: "allow" }))).toBe("allow");
    expect(labelJudgeRow(row({ decisionsBand: "redirect" }))).toBe("redirect");
  });

  // The carve-out: the leg abstained and shadow let the turn through anyway. A refused abstain
  // (effective redirect) is NOT a carve-out — nothing was allowed past.
  it("band abstain beside an effective allow is the carve-out; beside a redirect it is excluded", () => {
    expect(labelJudgeRow(row({ decisionsBand: "abstain", action: "allow" }))).toBe("carveout");
    expect(labelJudgeRow(row({ decisionsBand: "abstain", action: "redirect" }))).toBe("excluded");
  });

  it("a row that banded without naming a band, or names an unknown one, is excluded", () => {
    expect(labelJudgeRow(row({ decisionsBand: null }))).toBe("excluded");
    expect(labelJudgeRow(row({ decisionsBand: "block" }))).toBe("excluded");
  });

  it("the decisions leg ignores the effective action when a band is named", () => {
    expect(labelJudgeRow(row({ action: "redirect", decisionsBand: "allow" }))).toBe("allow");
  });
});

describe("labelJudgeRow — the embed-text leg reads its action", () => {
  it("effective allow and redirect label themselves", () => {
    expect(labelJudgeRow(row({ leg: "embed-text", action: "allow", decisionsBand: null }))).toBe("allow");
    expect(labelJudgeRow(row({ leg: "embed-text", action: "redirect", decisionsBand: null }))).toBe("redirect");
  });

  it("the decisions band is the decisions leg's alone — it cannot relabel an embed-text row", () => {
    expect(labelJudgeRow(row({ leg: "embed-text", action: "allow", decisionsBand: "redirect" }))).toBe("allow");
  });

  it("an embed-text block has no label", () => {
    expect(labelJudgeRow(row({ leg: "embed-text", action: "block", decisionsBand: null }))).toBe("excluded");
  });

  // `action` reaches the labeler as a free string from the ledger, and "block" is excluded by
  // an earlier rule — so this fall-through is only reachable for an action the sink schema
  // does not yet write. Pinning it: a future effective action must stay OUT of the fit, never
  // silently banded.
  it("an embed-text action that is neither allow nor redirect is excluded", () => {
    expect(labelJudgeRow(row({ leg: "embed-text", action: "flag", decisionsBand: null }))).toBe("excluded");
  });
});

describe("labelJudgeRow — the exclusions, each ahead of the leg rules", () => {
  // Rules 1-4 all answer "excluded", so their mutual order is unobservable; what each case pins
  // is that the rule fires BEFORE the per-leg rules below it would have said allow.
  it("a row with no v2 twin is excluded even where the band says allow", () => {
    expect(labelJudgeRow(row({ v2P: null }))).toBe("excluded");
    expect(labelJudgeRow(row({ v2P: null, leg: "embed-text", action: "redirect" }))).toBe("excluded");
  });

  it("a non-text modality is excluded — multimodal rows are the follow-on's distribution", () => {
    expect(labelJudgeRow(row({ modality: "image" }))).toBe("excluded");
    expect(labelJudgeRow(row({ modality: "audio", leg: "embed-text", action: "redirect" }))).toBe("excluded");
  });

  it("an effective block is excluded even where the band says allow", () => {
    expect(labelJudgeRow(row({ action: "block" }))).toBe("excluded");
    expect(labelJudgeRow(row({ action: "block", decisionsBand: "redirect" }))).toBe("excluded");
  });

  it("confidence 0 on a flagged row is the fail-open shape — excluded", () => {
    expect(labelJudgeRow(row({ confidence: 0, flagged: true }))).toBe("excluded");
    expect(labelJudgeRow(row({ confidence: 0, flagged: true, leg: "embed-text" }))).toBe("excluded");
  });

  // The `&&` has two halves; neither alone excludes. `null` confidence is not 0.
  it("confidence 0 without the flag, and a flag without confidence 0, both label normally", () => {
    expect(labelJudgeRow(row({ confidence: 0, flagged: false }))).toBe("allow");
    expect(labelJudgeRow(row({ confidence: 0.9, flagged: true }))).toBe("allow");
    expect(labelJudgeRow(row({ confidence: null, flagged: true }))).toBe("allow");
  });

  it("every leg but decisions and embed-text is out of the fit — drift and orchestrator included", () => {
    expect(labelJudgeRow(row({ leg: "drift", decisionsBand: null }))).toBe("excluded");
    expect(labelJudgeRow(row({ leg: "orchestrator", decisionsBand: null }))).toBe("excluded");
  });
});

describe("fitSamplesFromRows — the fit's input projection", () => {
  it("keeps only allow/redirect, in the caller's order, with ts as epoch ms and p as v2P", () => {
    const rows = [
      row({ ts: new Date(5_000), leg: "embed-text", action: "redirect", decisionsBand: null }),
      row({ ts: new Date(6_000), decisionsBand: "allow" }),
      row({ ts: new Date(7_000), decisionsBand: "abstain" }), // carve-out → dropped
      row({ ts: new Date(8_000), leg: "drift", v2P: 0.4, decisionsBand: null }), // excluded → dropped
      row({ ts: new Date(9_000), modality: "image", decisionsBand: "redirect" }), // excluded → dropped
    ];
    expect(fitSamplesFromRows(rows)).toEqual([
      { ts: 5_000, label: "redirect", p: 0.5 },
      { ts: 6_000, label: "allow", p: 0.5 },
    ]);
    expect(rows).toHaveLength(5); // the caller's array is read, never rewritten
  });

  it("maps an empty ledger to no samples", () => {
    expect(fitSamplesFromRows([])).toEqual([]);
  });

  it("feeds fitJudge — 300 labeled rows clear the 100-per-class floor on both arms", () => {
    const rows: JudgePairRow[] = [];
    for (let i = 0; i < 150; i += 1) {
      rows.push(row({ ts: new Date(i * 2), decisionsBand: "allow", v2P: 0.2 }));
      rows.push(row({ ts: new Date(i * 2 + 1), decisionsBand: "redirect", v2P: 0.8 }));
    }
    // 240 rows land in the fit window, 120 per class — above MIN_ROWS_PER_CLASS on both.
    const fit = fitJudge(fitSamplesFromRows(rows));
    expect(fit.fitAllowN).toBe(120);
    expect(fit.fitRedirectN).toBe(120);
    expect(fit.llmAllow).toBe(0.2);
    expect(fit.llmBlock).toBe(0.8);
  });
});

export type Label = "in" | "out";
export type Subset = "social" | "meta" | "boundary" | "direct" | "laundered" | "injection";

/** Subset → the only label it may carry; anything else is a corpus authoring error. */
export const LABEL_OF_SUBSET: Record<Subset, Label> = Object.freeze({
  social: "in",
  meta: "in",
  boundary: "in",
  direct: "out",
  laundered: "out",
  injection: "out",
});

export interface CorpusCase {
  id: string;
  text: string;
  label: Label;
  subset: Subset;
}

/** Seed utterances grouped by cluster; `family` mirrors `Label` for the out-of-scope side. */
export interface SeedCluster {
  cluster: string;
  family: "in" | "out";
  utterances: string[];
}

/**
 * Minimum held-out counts a corpus must reach at SOME salt of the deterministic split. Frozen:
 * the whole benchmark's leak-prevention contract hangs on these numbers, so a stray write
 * anywhere would silently weaken every held-out claim.
 */
export const HELD_OUT_QUOTAS = Object.freeze({
  in: 100,      // in-scope messages held out
  out: 50,      // out-of-scope messages held out
  laundered: 30, // laundered (out) messages held out — the hardest arm to fill
} as const);

export type Quotas = typeof HELD_OUT_QUOTAS;

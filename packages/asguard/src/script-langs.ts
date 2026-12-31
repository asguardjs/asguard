/**
 * A LEAF module: the playground's two pure helpers that outlive it, with nothing behind them.
 *
 * Why a leaf at all: the umbrella root (`src/index.ts`) re-exports `scriptLang` and
 * `envTimeouts`, and they used to live in `playground.ts` — which imports storage-pg (and
 * through it `pg`, `readline`, `fs`) at import time. Root re-exporting from `playground.ts`
 * therefore made ANY root import load the whole pg stack, silently breaking
 * `create-asguard.ts`'s documented contract that "a deployment that never passes `pg` never
 * loads the pg stack" (the reason its own storage import there is dynamic). Moving the
 * helpers here and re-exporting from the leaf restores it: `index.ts` has no edge to
 * `playground.ts` or storage-pg, so importing the root loads none of it. The guarantee is
 * structural, not a lint rule — this module imports NOTHING, and that is the whole point:
 * anything added here is added to every root importer's load graph.
 *
 * Both helpers are pure: `scriptLang` is the ledger's coarse script stamp (any consumer
 * writing its own sink rows wants the same tag), and `envTimeouts` is the budget parser
 * behind the playground's `ASGUARD_EMBED_MS` / `ASGUARD_DECISIONS_MS` /
 * `ASGUARD_FILE_DECISIONS_MS`.
 */

/**
 * A coarse script tag for the ledger's `lang` column: the Unicode range of the first letter
 * decides, because a stamp of "what script the message is written in" needs one character
 * and no model call. Pure and ASCII-cheap — every message pays it once, on the sink path.
 *
 * Two things are skipped before the deciding character: whitespace, and leading decoration —
 * emoji, symbols and their joiners. A reply that opens with a thumbs-up is still written in
 * whatever script its first letter is in; letting the emoji decide would stamp the most
 * common real-world case (`"👋 مرحبا"`) as `latn`, which is exactly the stamp the read side
 * groups by. Unrecognized scripts (kana, hangul, devanagari, …) and text with no letter at
 * all (empty, whitespace-only, emoji-only) fall to `"latn"`: the stamp is a coarse bucket
 * for the ledger's read side, not a language identifier.
 *
 * Examples: `"hello there"` → latn · `"привет мир"` → cyrl · `"καλημέρα κόσμε"` → grek ·
 * `"مرحبا بالعالم"` → arab · `"שלום עולם"` → hebr · `"你好，世界"` → han ·
 * `"👋 مرحبا بالعالم"` → arab · `"🙂🙂"` → latn.
 */
export function scriptLang(text: string): string {
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    const code = ch.codePointAt(0) as number;
    // leading emoji and symbols are decoration, not script — skip them and keep looking for
    // the first letter (the ranges below are the emoji/symbol planes and their selectors)
    if (isDecoration(code)) continue;
    if (code >= 0x0370 && code <= 0x03ff) return "grek";
    if (code >= 0x0400 && code <= 0x04ff) return "cyrl";
    if (code >= 0x0590 && code <= 0x05ff) return "hebr";
    if (code >= 0x0600 && code <= 0x06ff) return "arab";
    // han covers the unified block, extensions A/B and the compatibility block
    if (code >= 0x4e00 && code <= 0x9fff) return "han";
    if (code >= 0x3400 && code <= 0x4dbf) return "han";
    if (code >= 0xf900 && code <= 0xfaff) return "han";
    if (code >= 0x20000 && code <= 0x2ebef) return "han";
    return "latn";
  }
  return "latn";
}

/** Code-point ranges that decorate a message without writing it — never decisive for the stamp. */
const DECORATION_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x200d, 0x200d], // zero-width joiner (the glue inside 👨‍👩‍👧 and friends)
  [0x2600, 0x26ff], // miscellaneous symbols (☀ ☾ ♻ …)
  [0x2700, 0x27bf], // dingbats (✂ ✨ ➜ …)
  [0x1f000, 0x1ffff], // the emoji planes: pictographs, emoticons, flags, modifiers, …
  [0xfe00, 0xfe0f], // variation selectors (the text-vs-emoji presentation switch)
];

function isDecoration(code: number): boolean {
  return DECORATION_RANGES.some(([lo, hi]) => code >= lo && code <= hi);
}

/**
 * Provider-call budgets from the environment, for slow links: `ASGUARD_EMBED_MS`
 * / `ASGUARD_DECISIONS_MS` / `ASGUARD_FILE_DECISIONS_MS` override the playground's
 * 2000/1500/10000ms defaults — the last one judges turns carrying attachments,
 * whose round-trip is seconds, not the text budget's 1.5s. Values must parse as
 * positive integers — anything else (absent, garbage, zero, negative) falls
 * back to the default, never an error at boot.
 */
export function envTimeouts(
  env: {
    ASGUARD_EMBED_MS?: string; ASGUARD_DECISIONS_MS?: string; ASGUARD_FILE_DECISIONS_MS?: string;
  },
): { embedMs: number; decisionsMs: number; fileDecisionsMs: number } {
  const parse = (value: string | undefined, fallback: number): number => {
    const n = value === undefined ? NaN : Number.parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    embedMs: parse(env.ASGUARD_EMBED_MS, 2000),
    decisionsMs: parse(env.ASGUARD_DECISIONS_MS, 1500),
    fileDecisionsMs: parse(env.ASGUARD_FILE_DECISIONS_MS, 10_000),
  };
}

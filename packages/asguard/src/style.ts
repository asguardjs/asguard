/**
 * The playground's colour, and the one piece of arithmetic that makes colour safe.
 *
 * Colour is SGR escape sequences — `\x1b[36m…\x1b[0m` — and those bytes occupy no columns. Every
 * piece of this REPL that lays text out by counting characters has to know that, or a coloured
 * prompt makes the `@`-picker's candidate block land one row too low and cut its rows in the
 * wrong place. `visibleWidth` is that knowledge, and it is the reason this module exists rather
 * than a bare `\x1b[36m` at a call site.
 *
 * No dependency: the codes are six bytes of de-facto standard, and a library would be one more
 * supply-chain entry to audit for the sake of them.
 *
 * Colour is OFF unless the output is a terminal that has not asked for none. That gate is not
 * politeness — the playground's own tests assert on captured text, and a piped run with escapes
 * in it is unparseable to everything downstream.
 */

/** The SGR codes this module uses, by name. Values are the numeric part between `[` and `m`. */
export const SGR = {
  bold: "1",
  dim: "2",
  red: "31",
  green: "32",
  yellow: "33",
  blue: "34",
  magenta: "35",
  cyan: "36",
  gray: "90",
} as const;

/** Set by a test to force the answer; undefined means ask the environment. */
let forced: boolean | undefined;

/**
 * Whether to emit colour. Off when `NO_COLOR` is set (the cross-platform convention), when
 * `TERM` is `dumb`, or when stdout is not a terminal.
 */
export function styleEnabled(): boolean {
  if (forced !== undefined) return forced;
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.TERM === "dumb") return false;
  return process.stdout.isTTY === true;
}

/** The test seam: `undefined` hands the decision back to the environment. */
export function setStyleEnabled(next: boolean | undefined): void {
  forced = next;
}

/**
 * `text` in the given codes, or `text` itself when colour is off. One reset closes the run, so
 * a style can never leak into what is printed after it.
 */
export function paint(text: string, ...codes: string[]): string {
  if (text === "") return "";
  if (!styleEnabled()) return text;
  return `\x1b[${codes.join(";")}m${text}\x1b[0m`;
}

/** Every CSI escape sequence — SGR colour, and the cursor moves too. Zero columns, all of them. */
const ESCAPES = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * How many terminal columns `text` occupies, with escape sequences counted as none. Code units
 * otherwise, which is the same convention `rowsOf` has always used and keeps the two in step; a
 * wide glyph still counts as one here, which is the declared gap in the picker's row arithmetic.
 */
export function visibleWidth(text: string): number {
  return text.replace(ESCAPES, "").length;
}

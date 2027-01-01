/**
 * The passive `@`-mention picker: readline keeps the terminal for the whole session, and this
 * module only ever WATCHES. Nothing here calls `setRawMode`, reads stdin directly, or removes
 * readline's own keypress handling for the length of a search — the three things that made the
 * raw-mode editor it replaces cost a fix per terminal quirk.
 *
 * The split is deliberate. Everything above the line is pure: rows of a string, the gap between
 * the caret and the line's end, the candidate rows, the whole paint frame as one string. Each is
 * unit-tested without a terminal, and none can eat a keystroke. What little state the picker
 * keeps lives in `attachMentionPicker`, which owns exactly one listener.
 */
import {
  commonPrefix,
  mentionContext,
  rankFiles,
  searchRoot,
  walkFiles,
  type MentionContext,
  type SearchFile,
} from "./path-search.js";
import { SGR, paint, visibleWidth } from "./style.js";

/** Candidates shown at once; anything past this collapses into one `… N more` row. */
export const MAX_SHOWN = 8;

/**
 * The slice of the terminal the picker writes to. `write` carries the candidate block and the
 * newlines that make room for it; `columns`/`rows` read the geometry that keeps the block inside
 * the screen it is drawn on.
 */
export interface PickerIo {
  write(text: string): void;
  /** `output.columns`, injected; a non-TTY stream reports 0, so callers fall back themselves. */
  columns(): number;
  /** `output.rows`, injected. */
  rows(): number;
}

/** The six keys the picker can take from readline while a mention is live. */
export type OwnedKey = "up" | "down" | "tab" | "escape" | "return" | "enter";

/** One keypress event's key object, as readline hands it to a `keypress` listener. */
export type KeypressKey = { name?: string; sequence?: string };

/**
 * The seam the whole picker rests on: ONE rewire of the input stream's `keypress` listeners,
 * for the length of the session. readline attaches its own keypress listener to `input` when the
 * interface is constructed; this captures those, takes them off, and puts a single dispatcher in
 * their place that hands every key to `onKey` first. `onKey` returns `true` to swallow — readline
 * never sees that key — and `false` to pass it through untouched.
 *
 * Why the EventEmitter and not something tidier: `rl._ttyWrite` looks like the obvious hook and
 * is INERT on `node:readline/promises`, which is what the playground imports. The promises
 * Interface dispatches through a private symbol method rather than the compat accessor the
 * callback Interface carries, so an override there is never called and every "swallowed" key
 * lands in the buffer. The listener array is identical on both interfaces, has been stable for
 * a decade, and is the layer with no reason to diverge.
 *
 * This is NOT the old design's mute. That removed readline's listener for the length of each
 * search and re-added it after, which is why every readline editing key died while a search was
 * open. Here readline's own handling runs for every key the picker does not claim, and it runs
 * first-hand, on the same keystroke.
 *
 * The `keypress` event still reaches every LATER listener after a swallow — an early return from
 * this dispatcher does not stop the emission — so the picker paints from a listener of its own
 * and gets one paint site for owned and native keys alike.
 */
export function rewireKeypress(
  input: NodeJS.ReadStream,
  onKey: (s: string, key: KeypressKey) => boolean,
): () => void {
  const theirs = [...(input.listeners("keypress") as ((s: string, key: KeypressKey) => void)[])];
  input.removeAllListeners("keypress");
  const dispatch = (s: string, key: KeypressKey): void => {
    if (onKey(s, key)) return;
    for (const listener of theirs) listener(s, key);
  };
  input.on("keypress", dispatch);
  return () => {
    input.off("keypress", dispatch);
    for (const listener of theirs) input.on("keypress", listener);
  };
}

/**
 * How many rows a string occupies BEYOND its first — `floor`, which is readline's own model
 * (`kGetDisplayPos` answers `floor(offset / columns)`) and therefore the one the screen agrees
 * with. A string exactly one row wide is TWO rows as far as readline is concerned: its
 * `_refreshLine` writes a padding space when the line ends on a column boundary, precisely to
 * defeat the terminal's deferred wrap, so the caret really does land on the next row. `ceil`
 * minus one would call that one row and paint the block one row too high, with a blank gap.
 *
 * Code units, not display cells: a CJK glyph that renders two cells wide counts as one here,
 * which can land the block one row off for the frame it is typed in. The raw-mode editor had
 * the same gap, and closing it means carrying a width table for no gain the eye can see.
 */
export const rowsOf = (text: string, columns: number): number =>
  Math.floor(visibleWidth(text) / columns);

/**
 * How many rows below the caret the input line's last row sits. The prompt counts, because
 * readline wraps on the prompt's width too. Zero for every line that fits one row — which is
 * most of them, and why the common paint is one row down from where the caret already is.
 */
export function rowsBelow(prompt: string, line: string, cursor: number, columns: number): number {
  return rowsOf(prompt + line, columns) - rowsOf(prompt + line.slice(0, cursor), columns);
}

/**
 * The candidate rows. `>` marks the selection, a directory gains its `/`, and anything past
 * `budget` collapses into one `… N more` row whose count is TRUE — the caller ranks the whole
 * walk, not a capped slice, so the remainder is what it says it is.
 *
 * The remainder row is worth a candidate slot: a budget of 4 shows 3 candidates and the count,
 * because "… 9 more" tells the user to keep typing while a silently truncated list does not.
 * A budget under 2 cannot carry a candidate AND the count, so it shows nothing — the line
 * alone, which is what a caret on the screen's last row leaves room for.
 */
export function blockRows(
  candidates: readonly SearchFile[],
  selected: number,
  budget: number,
  columns: number,
): string[] {
  if (budget < 1 || candidates.length === 0) return [];
  // The path is cut, never the gutter: the `>` is the selection marker, and a cut that ate it
  // would leave the highlighted row looking unhighlighted. Width leaves one column clear so no
  // row can wrap — an uncut long path wraps, and one logical row then eats two screen rows while
  // `budget` counted one, overflowing the bottom and shoving the prompt up out from under the caret.
  const GUTTER = 2;
  const width = Math.max(1, columns - 1 - GUTTER);
  const cut = (text: string): string => {
    if (text.length <= width) return text;
    // cut from the LEFT and mark it: the tail is the filename, which is the whole point of the
    // row, while the head is a directory prefix the user can infer. An absolute path out of a
    // deep tmpdir is easily 100 characters, and slicing the right end off it would leave a list
    // of identical-looking truncated prefixes with no way to tell the candidates apart.
    const tail = `…${text.slice(-(width - 1))}`;
    // never leave half a surrogate pair at the seam — it would render as a broken glyph
    const first = tail.charCodeAt(1);
    return first >= 0xdc00 && first <= 0xdfff ? `…${tail.slice(2)}` : tail;
  };
  // The cut is measured on the PLAIN path and the colour goes on after it, so a row's visible
  // width never depends on how many escape bytes are in it.
  const row = (file: SearchFile, at: number): string => {
    const marker = at === selected ? paint("> ", SGR.bold, SGR.cyan) : "  ";
    const text = cut(`${file.relative}${file.isDir ? "/" : ""}`);
    if (file.isDir) return `${marker}${paint(text, SGR.bold, SGR.blue)}`; // a directory reads as one
    if (at === selected) return `${marker}${paint(text, SGR.bold, SGR.cyan)}`;
    return `  ${text}`; // an unhighlighted file stays plain, so the highlight is the bright thing
  };
  const slots = Math.min(MAX_SHOWN, budget);
  if (candidates.length <= slots) return candidates.map(row);
  // past here a count row is needed, and it takes the slot the last candidate would have had —
  // so one row of budget cannot carry both, and shows nothing rather than a silently cut list
  if (slots < 2) return [];
  const visible = slots - 1;
  return [
    ...candidates.slice(0, visible).map(row),
    paint(`  … ${candidates.length - visible} more`, SGR.dim),
  ];
}

/**
 * One whole repaint, as a single string: save the caret readline just parked, drop below the
 * input line's last row, wipe whatever block was there, draw the new one, and put the caret
 * back. Everything in it is RELATIVE to the caret — there is no absolute row anywhere, so a
 * terminal that scrolled under the picker cannot strand the frame a saved position could.
 *
 * `CSI s` / `CSI u` (save and restore the cursor) is what keeps the restore honest: it cannot
 * disagree with the painter's own row count the way an arithmetic climb back could.
 */
export function paintFrame(rows: readonly string[], below: number): string {
  const body = rows.length > 0 ? rows.join("\r\n") : "";
  return `\x1b[s\x1b[${below + 1}B\r\x1b[J${body}\x1b[u`;
}

/**
 * Make room for a block of `wanted` rows under the input line, and say how much room there is.
 *
 * THIS REPLACES THE CURSOR REPORT. The first design asked the terminal where the caret was
 * (`ESC[6n`) and clamped the block to the rows still available. That failed twice over: in a
 * REPL the prompt rests on the screen's bottom row nearly always — every printed verdict pushes
 * it down — so the clamp answered "no room" exactly when the user was typing and the block was
 * empty; and Node's CSI decoder splits a multi-digit report into pieces, typing a stray `R`
 * into the line. Both are gone, because neither the question nor the clamp is needed.
 *
 * The arithmetic, with `R` the caret's absolute row, `S` the screen height, `below` the rows
 * between the caret and the line's end, `m` the newlines written and `n` the rows wanted:
 *
 *   scroll needed      σ = (R + below + n) − S
 *   newlines to write  m = n + below     (independent of R)
 *
 * `m` is independent of the caret's row because the newlines that do NOT scroll are exactly the
 * ones that climb back to it. A line at the top of the screen therefore costs a cursor down-and-
 * back with nothing written in between — invisible — while a line at the bottom scrolls by
 * precisely what it lacks. And it is self-correcting on repeat calls: from a line already
 * `roomMade` rows above the bottom, asking for more scrolls exactly the difference.
 *
 * Scrolling is safe where painting past the bottom margin is not: `CSI B` stops at the margin
 * without scrolling, so an erase down there takes the prompt row with it, whereas newlines move
 * the whole screen up and leave the line intact, just higher.
 */
export function roomFor(wanted: number, below: number): number {
  return wanted + below;
}

/**
 * Whether the picker takes this key from readline, and only ever while a mention is live.
 *
 * Tab is always the picker's: readline's own use for it is to insert a tab character, which is
 * never what someone typing a mention meant. Everything else is taken only when there is a
 * candidate to act on — the arrows navigate the list, Esc dismisses it, Enter picks from it,
 * and with an empty list none of those mean anything. Gating them gives the keys back to
 * readline, which is the whole point: with `@zzz` in the line and nothing to navigate, Up is
 * history again, and Enter sends the message the user typed rather than silently eating the
 * turn.
 *
 * `return` and `enter` are both spellings of the same key — `\r` arrives as `return`, `\n` as
 * `enter` — and a picker that owned only one of them would submit the turn on the other.
 */
export function isOwnedKey(name: string | undefined, hasCandidate: boolean): boolean {
  return ownedKeyOf(name, hasCandidate) !== undefined;
}

/**
 * Which key the picker takes, narrowed to the six it can actually take — or undefined.
 *
 * The narrow return is what makes `onKey`'s switch EXHAUSTIVE, and the exhaustiveness is what
 * lets there be no `default` arm: the compiler proves every owned key is handled, so there is no
 * unreachable branch to leave untested. A boolean forced the switch to carry a dead `default`
 * that no test could reach.
 */
export function ownedKeyOf(name: string | undefined, hasCandidate: boolean): OwnedKey | undefined {
  if (name === "tab") return "tab";
  if (!hasCandidate) return undefined;
  if (name === "up" || name === "down" || name === "escape" || name === "return" || name === "enter") {
    return name;
  }
  return undefined;
}

// ─── the picker itself ───

/**
 * The slice of readline's interface the picker needs. The real `rl` satisfies it structurally —
 * readline types `line`/`cursor` readonly, but the fields are writable and writing them is how a
 * spliced pick gets back into the buffer. `input` is spelled out rather than reached for as a
 * private property, so a test's fake carries it explicitly.
 */
export interface MentionPickerReadline {
  /** The buffer as readline holds it. */
  line: string;
  /** The caret. */
  cursor: number;
  getPrompt(): string;
  /** Repaints prompt + buffer in one frame. */
  prompt(preserveCursor?: boolean): void;
}

/**
 * What the picker needs from the outside. The streams are spelled out rather than reached off
 * `rl` because Node's `Interface` type declares neither `input` nor `output` — they exist on the
 * instance, but a picker that read them would need two casts, and the caller already has both
 * in scope from the `createInterface` call.
 */
export interface MentionPickerOptions {
  /** The stream readline is reading — the seam rewrites its `keypress` listeners. */
  input: NodeJS.ReadStream;
  /** Where the candidate block, and the newlines that make room for it, go. */
  io: PickerIo;
  /** Directory the search walks. */
  root: string;
}

/** The picker's output over a real stdout-like stream. */
export function pickerIo(out: NodeJS.WriteStream): PickerIo {
  return {
    write: (text) => out.write(text),
    columns: () => out.columns ?? 0,
    rows: () => out.rows ?? 0,
  };
}

/**
 * Replace the mention `ctx` spans with `@replacement` plus `suffix`, and say where the caret
 * belongs afterwards. The whole token goes — `ctx.end`, not the caret — so picking from the
 * middle of `@worcester` cannot leave `cester` behind.
 *
 * `suffix` is the difference between the two things a splice can mean. A picked FILE gets a
 * space, which parks the caret outside the mention and closes the picker: the user is done with
 * this one and is going on to type their sentence. A Tab completion or a walk into a directory
 * gets nothing, which parks the caret still inside the mention and keeps the picker open on the
 * narrowed list.
 */
export function spliceInto(
  line: string,
  ctx: MentionContext,
  replacement: string,
  suffix: string,
): { line: string; cursor: number } {
  const next = `${line.slice(0, ctx.start)}@${replacement}${suffix}${line.slice(ctx.end)}`;
  return { line: next, cursor: ctx.start + 1 + replacement.length + suffix.length };
}

/** What Tab rewrites the query to — the longest shared directory segment, or the one candidate. */
function completionOf(candidates: readonly SearchFile[]): string | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) {
    const only = candidates[0] as SearchFile;
    return only.isDir ? `${only.path}/` : only.path;
  }
  return commonPrefix(candidates) || undefined;
}

/**
 * Attach the passive `@`-mention picker to a live readline. Returns the uninstaller.
 *
 * readline keeps the terminal for the whole session. The picker owns exactly one keypress
 * listener, and that listener does three things in order: take the keys that are its own while a
 * mention is live, hand everything else straight to readline, and then repaint. Nothing here
 * calls `setRawMode`, reads stdin directly, or removes readline's handling for the length of a
 * search — which is why every readline editing key, the arrows and Ctrl-A/E/U/W/K all keep working
 * with a candidate block on screen. The raw-mode editor this replaces muted readline to take the
 * terminal, and each of those keys died one fix at a time.
 *
 * The picker asks the terminal NOTHING. It never queries the cursor position, so there is no
 * round trip to time out, no report to parse, and no answer to race a keystroke. Room for the
 * block is made by scrolling — see `roomFor` — and the block itself is placed RELATIVELY, off the
 * caret readline just parked, so no absolute screen row is ever relied on and nothing can go
 * stale under it. The worst outcome anywhere in this module is cosmetic: no keystroke is ever
 * lost, because every key is either handled and repainted or handed to readline untouched.
 */
export function attachMentionPicker(
  rl: MentionPickerReadline,
  opts: MentionPickerOptions,
): () => void {
  const { input, io, root } = opts;
  const FALLBACK_COLUMNS = 80;
  /** Only reachable on a stream that cannot say how tall it is, so 24 is a guess. */
  const FALLBACK_ROWS = 24;

  let files: SearchFile[] = [];
  /** The directory `files` was walked from — a change of root is a change of list. */
  let walked: string | undefined;
  let candidates: SearchFile[] = [];
  let selected = 0;
  /** The query the candidates were ranked against — a change resets the highlight. */
  let ranked = "";
  /** Whether the previous repaint had a live mention: its rising edge is a fresh open. */
  let live = false;
  let drawn = false;
  /** The mention Esc closed. Cleared once the caret leaves it, so it reopens on a fresh `@`. */
  let dismissed: number | undefined;
  /**
   * Rows of room the last makeRoom established under the line. Monotonic while a mention is
   * live, reset when it ends — so a narrowing query costs nothing and a widening one scrolls only
   * the difference.
   */
  let roomMade = 0;

  const columns = (): number => io.columns() || FALLBACK_COLUMNS;
  const rows = (): number => io.rows() || FALLBACK_ROWS;

  /** The mention the caret sits in, dismissal notwithstanding. */
  const rawContext = (): MentionContext | undefined => mentionContext(rl.line, rl.cursor);

  /**
   * The live mention, or undefined when there is none OR when Esc closed this one. Keyed on the
   * `@`'s own index, so typing more characters into a dismissed token does not reopen it, and
   * moving the caret out of the token and back in does.
   */
  const context = (): MentionContext | undefined => {
    const raw = rawContext();
    return raw !== undefined && raw.start !== dismissed ? raw : undefined;
  };

  /** Scroll `room` rows clear under the line, or nothing if that much is already free. */
  const makeRoom = (wanted: number, prompt: string): void => {
    // never ask for more room than the screen can hold a line and a block in
    const room = Math.min(wanted, Math.max(1, rows() - 2));
    if (room <= roomMade) return; // narrowing costs nothing
    const scroll = roomFor(room, rowsBelow(prompt, rl.line, rl.cursor, columns()));
    io.write("\r\n".repeat(scroll));
    io.write(`\x1b[${scroll}A`); // back up to the caret's row, which scrolled up by the same amount
    rl.prompt(true); // repaint the line where the scroll left it — and clear below it
    roomMade = room;
  };

  /** Repaint, or erase what was painted. One write either way. */
  const sync = (): void => {
    const raw = rawContext();
    if (raw === undefined) dismissed = undefined; // the caret left the mention it dismissed
    const ctx = raw !== undefined && raw.start === dismissed ? undefined : raw;
    // the room the PREVIOUS frame had: the erase below needs it, and a closing mention resets it
    const hadRoom = roomMade;
    if (ctx === undefined) {
      live = false;
      roomMade = 0; // the room goes with the mention that needed it
    } else {
      // the walk FOLLOWS THE QUERY: `@../x` walks the parent, `@/tmp/x` walks /tmp, `@x` walks the
      // working directory. A fresh mention is also a fresh walk, so files created since the last
      // one appear — at today's cost of one walk per open (or per root change) rather than per key.
      const target = searchRoot(ctx.query, root);
      if (!live || target.root !== walked) {
        files = walkFiles(target.root, 5000, target.prefix);
        walked = target.root;
      }
      if (!live || ctx.query !== ranked) {
        // rank the query with its escaping directory part stripped; the paths carry that part as
        // their prefix, so the two still line up character for character
        candidates = rankFiles(target.query, files, files.length).map((hit) => hit.file);
        selected = 0;
        ranked = ctx.query;
      }
      live = true;
    }
    const prompt = rl.getPrompt();
    // what the block would be at full height, before the room clips it
    const wanted = ctx === undefined ? 0 : Math.min(MAX_SHOWN, candidates.length);
    if (wanted > 0) makeRoom(wanted, prompt);
    const block = ctx === undefined ? [] : blockRows(candidates, selected, roomMade, columns());
    if (block.length > 0) {
      io.write(paintFrame(block, rowsBelow(prompt, rl.line, rl.cursor, columns())));
      drawn = true;
    } else if (drawn && hadRoom > 0) {
      // readline's own repaint already cleared the block on any key it handled; this is for the
      // swallows, which skipped it. A budget of zero means the line now fills the screen, and
      // erasing there would take the prompt row with it — the next keystroke clears it instead.
      io.write(paintFrame([], rowsBelow(prompt, rl.line, rl.cursor, columns())));
      drawn = false;
    }
  };

  const onKey = (_s: string, key: KeypressKey): boolean => {
    const ctx = context();
    if (ctx === undefined) return false;
    const owned = ownedKeyOf(key?.name, candidates.length > 0);
    if (owned === undefined) return false;

    switch (owned) {
      case "up":
        selected = Math.max(selected - 1, 0);
        break;
      case "down":
        selected = Math.min(selected + 1, Math.max(candidates.length - 1, 0));
        break;
      case "escape":
        dismissed = ctx.start;
        break;
      case "tab": {
        const completion = completionOf(candidates);
        if (completion !== undefined) {
          const spliced = spliceInto(rl.line, ctx, completion, "");
          rl.line = spliced.line;
          rl.cursor = spliced.cursor;
          rl.prompt(true);
        }
        break;
      }
      case "return":
      case "enter": {
        const picked = candidates[selected];
        if (picked === undefined) break;
        // a directory is a step, not a pick: splice its path with a trailing slash and no space,
        // so the caret stays in the mention and the children come up
        const step = picked.isDir ? `${picked.path}/` : picked.relative;
        const spliced = spliceInto(rl.line, ctx, step, picked.isDir ? "" : " ");
        rl.line = spliced.line;
        rl.cursor = spliced.cursor;
        rl.prompt(true);
        break;
      }
    }
    return true;
  };

  const detach = rewireKeypress(input, onKey);
  // the paint site. It goes on AFTER the dispatcher, so readline has already updated the buffer
  // by the time it runs — and the keypress event still reaches it when the dispatcher swallowed,
  // which is what gives owned and native keys one repaint path.
  const paint = (): void => sync();
  input.on("keypress", paint);
  return () => {
    input.off("keypress", paint);
    detach();
  };
}

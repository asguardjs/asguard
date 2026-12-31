import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  attachMentionPicker,
  blockRows,
  isOwnedKey,
  paintFrame,
  rewireKeypress,
  roomFor,
  rowsBelow,
  rowsOf,
  spliceInto,
  type MentionPickerOptions,
  type PickerIo,
} from "../src/mention-picker.js";
import { SGR, paint, setStyleEnabled, visibleWidth } from "../src/style.js";
import type { SearchFile } from "../src/path-search.js";
import { createInterface, type Interface as RlInterface } from "node:readline/promises";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const f = (path: string, isDir = false): SearchFile => ({ path, relative: `./${path}`, isDir });

/** Twelve files, so every cap-and-remainder case has a true remainder to spend a slot on. */
const many: SearchFile[] = Array.from({ length: 12 }, (_, at) => f(`f${at}`));

describe("the picker's pure geometry", () => {
  it("rowsOf counts the wrapped rows a string needs, the way readline counts them", () => {
    expect(rowsOf("abc", 80)).toBe(0);
    expect(rowsOf("a".repeat(79), 80)).toBe(0);
    expect(rowsOf("a".repeat(80), 80)).toBe(1); // readline pads past a column boundary
    expect(rowsOf("a".repeat(81), 80)).toBe(1);
    expect(rowsOf("a".repeat(160), 80)).toBe(2);
  });

  it("rowsBelow is the gap between the caret's row and the line's last row", () => {
    expect(rowsBelow("❯ ", "hi @wo", 6, 80)).toBe(0);
    // the line runs onto a second row while the caret sits on the first
    expect(rowsBelow("❯ ", `${"a".repeat(78)} @wo`, 4, 80)).toBe(1);
    // the caret at the very end of a wrapped line is on the line's last row already
    expect(rowsBelow("❯ ", `${"a".repeat(78)} @wo`, 82, 80)).toBe(0);
  });

  it("blockRows marks the selection and slashes a directory", () => {
    expect(blockRows([f("assets", true), f("docs/x.md")], 0, 24, 80)).toEqual([
      "> ./assets/",
      "  ./docs/x.md",
    ]);
    expect(blockRows([f("assets", true), f("docs/x.md")], 1, 24, 80)).toEqual([
      "  ./assets/",
      "> ./docs/x.md",
    ]);
  });

  it("blockRows caps at MAX_SHOWN and spends a slot on the true remainder", () => {
    // 8 slots, 12 candidates: the count takes the eighth, so 7 show and 5 are counted
    expect(blockRows(many, 0, 24, 80)).toHaveLength(8);
    expect(blockRows(many, 0, 24, 80).at(-1)).toBe("  … 5 more");
    // a budget of 4 rows shows 3 candidates and spends the fourth on the remainder
    expect(blockRows(many, 0, 4, 80)).toHaveLength(4);
    expect(blockRows(many, 0, 4, 80).at(-1)).toBe("  … 9 more");
    // the narrowest budget that can carry a candidate AND a count
    expect(blockRows(many, 0, 2, 80)).toEqual(["> ./f0", "  … 11 more"]);
  });

  it("blockRows with no remainder spends the whole budget on candidates", () => {
    const few = many.slice(0, 3);
    expect(blockRows(few, 0, 24, 80)).toHaveLength(3);
    expect(blockRows(few, 0, 2, 80)).toHaveLength(2);
  });

  it("one row of budget still shows a lone candidate — it needs no count row", () => {
    // the commonest case of all: the caret is on the screen's last row, `makeRoom` scrolls one
    // row clear, and there is the one match
    expect(blockRows([f("assets/beach.png")], 0, 1, 80)).toEqual(["> ./assets/beach.png"]);
    // but one row cannot carry a candidate AND a count, so a longer list shows nothing
    expect(blockRows(many, 0, 1, 80)).toEqual([]);
  });

  it("no budget and no candidates are both no rows", () => {
    expect(blockRows(many, 0, 0, 80)).toEqual([]);
    expect(blockRows([], 0, 24, 80)).toEqual([]);
  });

  it("paintFrame saves the caret, drops below the line, wipes, draws, restores", () => {
    expect(paintFrame(["> ./a", "  ./b"], 0)).toBe("\x1b[s\x1b[1B\r\x1b[J> ./a\r\n  ./b\x1b[u");
    expect(paintFrame([], 2)).toBe("\x1b[s\x1b[3B\r\x1b[J\x1b[u");
  });

  it("roomFor is the newlines that make room, independent of the caret's row", () => {
    expect(roomFor(5, 0)).toBe(5);
    expect(roomFor(5, 2)).toBe(7); // the climb back has to clear the line's tail too
    expect(roomFor(1, 0)).toBe(1);
  });

  it("isOwnedKey takes Tab whenever live, and everything else only with a candidate", () => {
    // Tab is always the picker's: readline would otherwise insert a tab character
    expect(isOwnedKey("tab", false)).toBe(true);
    expect(isOwnedKey("tab", true)).toBe(true);
    // with nothing to navigate, the arrows and Esc go back to readline — Up is history again
    for (const name of ["up", "down", "escape"]) {
      expect(isOwnedKey(name, false)).toBe(false);
    }
    // no candidate highlighted: Enter belongs to readline, so an unmatched query still submits
    expect(isOwnedKey("return", false)).toBe(false);
    expect(isOwnedKey("enter", false)).toBe(false);
    expect(isOwnedKey("return", true)).toBe(true);
    expect(isOwnedKey("enter", true)).toBe(true);
    expect(isOwnedKey("backspace", true)).toBe(false);
    expect(isOwnedKey("a", true)).toBe(false);
    expect(isOwnedKey(undefined, true)).toBe(false);
  });
});

// ─── the seam: rewiring the keypress listeners ───
// A REAL readline over a fake TTY pair. Nothing is mocked away: the `data` → keypress pump,
// `rl.line`/`rl.cursor` maintenance and `_refreshLine` are Node's own, which is exactly what
// the seam has to get right against — `readline/promises` is what the playground imports, and
// it is the Interface where `rl._ttyWrite` is inert.
const fakeTty = (): { input: any; rl: RlInterface; writes: string[] } => {
  const input = new EventEmitter() as unknown as NodeJS.ReadStream;
  Object.assign(input, { isTTY: true, setRawMode: () => {}, pause: () => {}, resume: () => {} });
  const writes: string[] = [];
  const output = new EventEmitter() as unknown as NodeJS.WriteStream;
  Object.assign(output, { isTTY: true, columns: 80, rows: 24, write: (t: string) => void writes.push(t) });
  // readline holds a lone ESC for `escapeCodeTimeout` before it will name it "escape", because
  // the byte is ambiguous — it may be the first half of an arrow key. 5ms keeps the suite quick.
  return { input, rl: createInterface({ input, output, escapeCodeTimeout: 5 }), writes };
};

const send = (input: any, text: string): void => input.emit("data", Buffer.from(text));
/** Long enough for readline's escape timeout to fire, short enough to keep the suite quick. */
const settle = async (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";

describe("rewireKeypress — the seam that leaves readline in control", () => {
  it("swallows the keys it claims and passes every other one to readline", () => {
    const { input, rl } = fakeTty();
    rewireKeypress(input, (_s, key) => key.name === "up" || key.name === "tab");
    send(input, "hi\x1b[A\t!");
    expect(rl.line).toBe("hi!"); // the arrow and the tab never reached the buffer
    rl.close();
  });

  it("the keypress event still reaches later listeners after a swallow", () => {
    const { input, rl } = fakeTty();
    const seen: string[] = [];
    rewireKeypress(input, (_s, key) => key.name === "up");
    input.on("keypress", (_s: string, key: { name?: string }) => void seen.push(key.name ?? "?"));
    send(input, "a\x1b[A");
    expect(seen).toEqual(["a", "up"]); // the paint listener gets the swallowed key too
    expect(rl.line).toBe("a");
    rl.close();
  });

  it("the uninstaller puts readline's own listeners back in order", () => {
    const { input, rl } = fakeTty();
    const before = input.listeners("keypress");
    const detach = rewireKeypress(input, () => false);
    expect(input.listenerCount("keypress")).toBe(1);
    detach();
    expect(input.listeners("keypress")).toEqual(before);
    send(input, "abc");
    expect(rl.line).toBe("abc");
    rl.close();
  });
});

// ─── the picker itself ───
/**
 * A small, known tree: the picker is rooted at INNER, so the parent of INNER is PARENT — two directories and
 * nothing else. Walking the real tmpdir as a parent would drown the test in noise.
 */
const PARENT = join(tmpdir(), `picker-${process.pid}`);
const FIXTURE = join(PARENT, "inner");
const OTHER = join(PARENT, "other");

/** The last frame the picker painted — the one that ends by restoring the caret. */
const lastFrame = (writes: string[]): string => {
  for (let at = writes.length - 1; at >= 0; at--) {
    if ((writes[at] as string).includes("\x1b[u")) return writes[at] as string;
  }
  return "";
};
/** The highlighted candidate row of the last frame, without its `> ` gutter. */
const highlighted = (writes: string[]): string | undefined =>
  lastFrame(writes)
    .split("\r\n")
    .find((row) => row.startsWith(">"))
    ?.slice(2);
/** Every candidate row of the last frame, without its two-character gutter. */
const shown = (writes: string[]): string[] => {
  const frame = lastFrame(writes);
  const start = frame.indexOf("\x1b[J"); // past the save-and-drop prologue
  if (start === -1) return [];
  return frame
    .slice(start + "\x1b[J".length)
    .replace(/\x1b\[u$/, "")
    .split("\r\n")
    .filter((row) => row !== "")
    .map((row) => row.slice(2));
};
/** The picker's wiring over a fake TTY: the same `writes` array readline draws into. */
const opts = (input: any, writes: string[]): MentionPickerOptions => ({
  input,
  io: { write: (text: string) => writes.push(text), columns: () => 80, rows: () => 24 },
  root: FIXTURE,
});
/** A 20-column screen: narrow enough that the row budget shows in the output. */
const narrowIo = (writes: string[]): PickerIo => ({
  write: (text) => writes.push(text),
  columns: () => 20,
  rows: () => 24,
});

describe("attachMentionPicker — the passive picker", () => {
  beforeAll(() => {
    mkdirSync(join(FIXTURE, "assets"), { recursive: true });
    mkdirSync(join(FIXTURE, "docs"), { recursive: true });
    for (const name of ["assets/beach.png", "assets/dune.png", "docs/x.md"]) {
      writeFileSync(join(FIXTURE, name), "x");
    }
    mkdirSync(OTHER, { recursive: true });
    writeFileSync(join(OTHER, "outside.png"), "x");
  });
  afterAll(() => rmSync(PARENT, { recursive: true, force: true }));

  it("Review Focus 1: @nonexistent + Enter submits the turn rather than swallowing it", async () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    const answer = rl.question("❯ ");
    send(input, "@zzz");
    send(input, "\r");
    await expect(answer).resolves.toBe("@zzz");
    detach();
    rl.close();
  });

  it("Review Focus 2: a paste arriving as one chunk opens the picker with the pasted query", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "hi @be");
    expect(rl.line).toBe("hi @be"); // readline typed the whole chunk, unmuted
    expect(shown(writes)).toEqual(["./assets/beach.png"]);
    detach();
    rl.close();
  });

  it("Review Focus 3: the picker asks the terminal nothing — there is no round trip to fail", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@be");
    expect(writes.join("")).not.toContain("\x1b[6n"); // no cursor question, ever
    expect(lastFrame(writes)).toContain("./assets/beach.png"); // and the block painted anyway
    detach();
    rl.close();
  });

  it("Review Focus 4: the arrows carry the caret out of the mention and back into it", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@beac");
    expect(shown(writes)).toEqual(["./assets/beach.png"]);
    send(input, LEFT.repeat(5)); // ← back to index 0, which is before the @
    expect(rl.cursor).toBe(0);
    expect(lastFrame(writes)).not.toContain("./assets"); // the picker closed behind the caret
    send(input, RIGHT.repeat(5)); // → back into the mention
    expect(rl.cursor).toBe(5);
    expect(lastFrame(writes)).toContain("./assets/beach.png");
    detach();
    rl.close();
  });

  it("Review Focus 5: a wrapped line puts the block under the line's last row", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@beac");
    send(input, ` ${"z".repeat(100)}`); // the line runs onto a second row
    // ← back into the mention, which sits on the line's FIRST row
    send(input, LEFT.repeat(102));
    expect(rl.cursor).toBe(4);
    expect(lastFrame(writes)).toContain("\x1b[2B\r\x1b[J"); // one row further down than usual
    detach();
    rl.close();
  });

  it("a prompt on the screen's LAST row scrolls the screen clear and paints anyway", () => {
    // In a REPL the prompt rests on the bottom row most of the time — every printed verdict
    // pushes it down. Clamping to the room available here would mean the picker never appears.
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@be");
    expect(lastFrame(writes)).toContain("./assets/beach.png");
    // it wrote the newlines that scroll clear, and climbed back the same amount
    expect(writes.join("")).toMatch(/\r\n(?:\r\n)*\x1b\[\d+A/);
    detach();
    rl.close();
  });

  it("room is made once, not on every keystroke", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@"); // opens on the whole list: five rows of room
    const scrolls = () => writes.filter((w) => w.includes("\r\n")).length;
    const afterOpen = scrolls();
    send(input, "beac"); // narrows to one candidate — no further room needed
    expect(scrolls()).toBe(afterOpen);
    detach();
    rl.close();
  });

  it("a widening query scrolls only the difference", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@beac"); // one candidate: one row of room
    const oneRow = writes.filter((w) => w.includes("\r\n")).length;
    send(input, "\x7f".repeat(4)); // back to "@" — the whole list again, so more room
    expect(writes.filter((w) => w.includes("\r\n")).length).toBeGreaterThan(oneRow);
    expect(shown(writes).length).toBeGreaterThan(1);
    detach();
    rl.close();
  });

  it("backspacing over the @ deletes it and closes the picker", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@b");
    expect(lastFrame(writes)).toContain("./assets");
    send(input, "\x7f\x7f"); // "b", then "@"
    expect(rl.line).toBe(""); // one keypress per character — readline's own backspace
    expect(lastFrame(writes)).not.toContain("./assets");
    detach();
    rl.close();
  });

  it("readline's own editing keys reach the buffer while the picker is open", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "one @be");
    send(input, "\x01"); // Ctrl-A — home
    expect(rl.cursor).toBe(0);
    send(input, "\x05"); // Ctrl-E — end
    expect(rl.cursor).toBe(7);
    send(input, "\x15"); // Ctrl-U — clear to the start of the line
    expect(rl.line).toBe("");
    detach();
    rl.close();
  });

  it("Enter picks without submitting, and a second Enter submits", async () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    const answer = rl.question("❯ ");
    send(input, "@beac");
    send(input, "\r"); // the pick
    expect(rl.line).toBe("@./assets/beach.png ");
    send(input, "\r"); // now it submits
    await expect(answer).resolves.toBe("@./assets/beach.png ");
    detach();
    rl.close();
  });

  it("Down moves the highlight, and Enter picks whatever is highlighted", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@d"); // dune.png, docs and x.md all carry a d
    const top = highlighted(writes);
    send(input, "\x1b[B");
    const second = highlighted(writes);
    expect(second).not.toBe(top);
    send(input, "\r");
    expect(rl.line).toBe(`@${second as string} `);
    detach();
    rl.close();
  });

  it("Up and Down clamp at the ends of the list", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@d");
    const top = highlighted(writes);
    send(input, "\x1b[A"); // up off the top stays where it is
    expect(highlighted(writes)).toBe(top);
    for (let at = 0; at < 6; at++) send(input, "\x1b[B"); // down past the bottom
    const bottom = highlighted(writes);
    send(input, "\x1b[B");
    expect(highlighted(writes)).toBe(bottom);
    detach();
    rl.close();
  });

  it("Tab completes the shared directory prefix of two siblings", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@e"); // beach.png and dune.png both carry an e; assets is what they share
    send(input, "\t");
    expect(rl.line).toBe("@assets"); // no trailing space: the caret stays inside the mention
    expect(rl.cursor).toBe(7);
    detach();
    rl.close();
  });

  it("Tab on a single candidate completes it in full", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@beac");
    send(input, "\t");
    expect(rl.line).toBe("@assets/beach.png");
    detach();
    rl.close();
  });

  it("Enter on a directory walks into it and the picker stays open on its children", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@ass");
    send(input, "\r");
    expect(rl.line).toBe("@assets/"); // no trailing space, so the caret is still in the mention
    expect(rl.cursor).toBe(8);
    expect(lastFrame(writes)).toContain("./assets/beach.png"); // the children are showing
    detach();
    rl.close();
  });

  it("Esc closes the picker and it stays closed until the caret leaves the mention", async () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@be");
    expect(lastFrame(writes)).toContain("./assets");
    send(input, "\x1b");
    await settle(); // readline names a lone ESC only after its escape timeout
    expect(lastFrame(writes)).not.toContain("./assets");
    send(input, "a"); // still inside the mention — the picker must NOT reopen
    expect(lastFrame(writes)).not.toContain("./assets");
    detach();
    rl.close();
  });

  it("the walk refreshes on open, so a file created mid-session appears", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@lat");
    expect(lastFrame(writes)).not.toContain("./late.png");
    writeFileSync(join(FIXTURE, "late.png"), "x");
    send(input, " "); // close it
    send(input, "\x7f"); // back into the mention — a fresh open, a fresh walk
    expect(lastFrame(writes)).toContain("./late.png");
    rmSync(join(FIXTURE, "late.png"));
    detach();
    rl.close();
  });

  it("a row too long for the screen is cut from the LEFT — the filename is the part worth keeping", () => {
    const dir = join(FIXTURE, "deep");
    mkdirSync(dir, { recursive: true });
    const name = "z".repeat(120) + ".png";
    writeFileSync(join(dir, name), "x");
    try {
      const { input, rl, writes } = fakeTty();
      const detach = attachMentionPicker(rl, opts(input, writes));
      send(input, "@deep/z");
      const row = shown(writes)[0] as string;
      expect(row.length).toBeLessThanOrEqual(77);
      expect(row.startsWith("…")).toBe(true); // the cut is marked
      expect(row.endsWith(".png")).toBe(true); // and the filename survived it
      detach();
      rl.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("S2: a candidate row longer than the terminal is cut, so it cannot wrap and eat the budget", () => {
    const dir = join(FIXTURE, "long");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${"z".repeat(120)}.png`), "x");
    try {
      const { input, rl, writes } = fakeTty();
      const detach = attachMentionPicker(rl, opts(input, writes));
      send(input, "@zzz");
      expect(shown(writes).length).toBeGreaterThan(0);
      for (const row of shown(writes)) {
        expect(row.length).toBeLessThanOrEqual(77); // 80 columns, less the gutter and a margin
      }
      detach();
      rl.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("S6: with no candidate, the arrows are not the picker's to take", () => {
    // The playground never passes `history` to `createInterface`, so readline's own Up/Down
    // are inert in this REPL and there is nothing for them to recall. What matters is that the
    // picker does not CLAIM them: every key but Tab is gated on a candidate being present, so
    // the day the REPL grows history, Up will work inside a mention that matched nothing.
    expect(isOwnedKey("up", false)).toBe(false);
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@zzz");
    expect(lastFrame(writes)).not.toContain("./assets"); // nothing matched, nothing painted
    send(input, "\x1b[A");
    expect(rl.line).toBe("@zzz"); // and the key left the line alone
    detach();
    rl.close();
  });

  it("the uninstaller leaves readline exactly as it was", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    detach();
    send(input, "@beac");
    expect(lastFrame(writes)).toBe(""); // the picker painted nothing
    expect(rl.line).toBe("@beac"); // and readline still types
    rl.close();
  });

  it("@../ searches the PARENT directory — the walk follows the path the user typed", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@../outs");
    expect(shown(writes)).toEqual(["../other/outside.png"]); // a file outside the root, found
    send(input, "\r");
    expect(rl.line).toBe("@../other/outside.png "); // and spliced as typed, so it still resolves
    detach();
    rl.close();
  });

  it("@/ re-roots on an absolute path, and the pick is absolute too", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, `@${OTHER}/outs`);
    send(input, "\r"); // the pick carries the whole path, whatever the display had to cut
    expect(rl.line).toBe(`@${OTHER}/outside.png `);
    detach();
    rl.close();
  });

  it("a path INSIDE the root does not re-root — the whole tree is still ranked", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@assets/be");
    expect(shown(writes)).toEqual(["./assets/beach.png"]);
    detach();
    rl.close();
  });

  it("climbing with @../ and walking into a directory keeps the prefix", () => {
    const { input, rl, writes } = fakeTty();
    const detach = attachMentionPicker(rl, opts(input, writes));
    send(input, "@../oth"); // the sibling directory itself
    send(input, "\r"); // walk into it
    expect(rl.line).toBe("@../other/");
    expect(shown(writes)).toEqual(["../other/outside.png"]); // its children, still prefixed
    detach();
    rl.close();
  });

  it("spliceInto replaces the whole token and parks the caret after the replacement", () => {
    expect(spliceInto("hi @wor ld", { start: 3, query: "wor", end: 7 }, "./w.png", " ")).toEqual({
      line: "hi @./w.png  ld",
      cursor: 12,
    });
    // no suffix: a Tab completion or a directory walk, where the caret must stay in the mention
    expect(spliceInto("@wor", { start: 0, query: "wor", end: 4 }, "assets", "")).toEqual({
      line: "@assets",
      cursor: 7,
    });
  });
});

describe("colour, and the arithmetic that has to know about it", () => {
  afterEach(() => setStyleEnabled(undefined));

  it("rowsOf counts COLUMNS, so a coloured prompt does not push the block down a row", () => {
    setStyleEnabled(true);
    const prompt = paint("❯ ", SGR.cyan);
    expect(visibleWidth(prompt)).toBe(2); // the escapes are not columns
    // 2 visible columns + 70 = 72, one row. Counting escape BYTES would call it 81 and wrap.
    expect(rowsOf(prompt + "a".repeat(70), 80)).toBe(0);
    expect(rowsOf(prompt + "a".repeat(78), 80)).toBe(1); // and it still wraps where it should
  });

  it("with colour off the candidate rows carry no escapes at all", () => {
    setStyleEnabled(false);
    const rows = blockRows([f("assets", true), f("docs/x.md")], 0, 24, 80);
    expect(rows).toEqual(["> ./assets/", "  ./docs/x.md"]);
  });

  it("with colour on, the selection is cyan-bold, a directory blue, the remainder dim", () => {
    setStyleEnabled(true);
    const twelve = Array.from({ length: 12 }, (_, at) => f(`f${at}`));
    const rows = blockRows(twelve, 0, 4, 80);
    expect(rows[0]).toBe("\x1b[1;36m> \x1b[0m\x1b[1;36m./f0\x1b[0m"); // the highlighted candidate
    expect(rows[1]).toBe("  ./f1"); // an unhighlighted file stays plain
    expect(rows.at(-1)).toBe("\x1b[2m  … 9 more\x1b[0m"); // the remainder is quiet
    expect(blockRows([f("assets", true)], 0, 24, 80)[0]).toBe(
      "\x1b[1;36m> \x1b[0m\x1b[1;34m./assets/\x1b[0m", // a directory reads as a directory
    );
  });

  it("colour never widens a row past the screen — the cut is measured on the visible text", () => {
    setStyleEnabled(true);
    const dir = join(FIXTURE, "deep");
    mkdirSync(dir, { recursive: true });
    const name = "z".repeat(120) + ".png";
    writeFileSync(join(dir, name), "x");
    try {
      const long: SearchFile = { path: `deep/${name}`, relative: `./deep/${name}`, isDir: false };
      for (const row of blockRows([long], 0, 24, 80)) {
        expect(visibleWidth(row)).toBeLessThanOrEqual(79); // one column clear of an 80-column screen
        expect(row).toContain(".png"); // and the cut still keeps the filename
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

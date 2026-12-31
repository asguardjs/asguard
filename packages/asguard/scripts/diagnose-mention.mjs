#!/usr/bin/env node
/**
 * Why does `@` do nothing? One run, one verdict.
 *
 *   node packages/asguard/scripts/diagnose-mention.mjs
 *
 * Run this in the SAME terminal where the playground misbehaves. It reports, layer by layer,
 * which one is dead — the checkout, the TTY, the picker's attach, the cursor question, or the
 * terminal's answer.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const say = (ok, name, detail = "") =>
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? `  — ${detail}` : ""}`);

console.log("\n─── @-mention diagnostic ───");

// 1. is this checkout the one with the passive picker?
const here = process.cwd();
const hasPicker = ["packages/asguard/src/mention-picker.ts"].some((p) => existsSync(`${here}/${p}`));
say(hasPicker, "this checkout has the passive picker", hasPicker ? here : `${here} — no mention-picker.ts`);

// 2. is the playground even wired to it?
let wired = false;
let escapeTimeout = null;
try {
  const src = await import("node:fs").then((fs) => fs.readFileSync(`${here}/packages/asguard/src/playground.ts`, "utf8"));
  wired = src.includes("attachMentionPicker(rl, { input, io: pickerIo(output), root: process.cwd() })");
  escapeTimeout = src.match(/escapeCodeTimeout:\s*(\d+)/)?.[1] ?? null;
} catch {
  /* no source here at all */
}
say(wired, "playground.ts wires the picker into the REPL", wired ? `escapeCodeTimeout=${escapeTimeout}` : "not wired");

// 3. are stdout and stdin a terminal? readline only speaks keypress when stdout is.
say(process.stdout.isTTY === true, "stdout is a TTY", `isTTY=${process.stdout.isTTY} rows=${process.stdout.rows} cols=${process.stdout.columns}`);
say(process.stdin.isTTY === true, "stdin is a TTY", `isTTY=${process.stdin.isTTY}`);

if (!process.stdout.isTTY || !process.stdin.isTTY) {
  console.log("\nVERDICT: not a terminal. The picker gates on `rl.terminal`, which follows stdout.");
  console.log("Run it directly in a terminal tab — not piped, not through a task runner.\n");
  process.exit(1);
}

// 4. does the picker paint with no terminal round trip? it asks the terminal nothing, so the
//    only environmental fact that matters is the screen geometry it reads.
say(process.stdout.rows > 0, "the screen reports its height", `rows=${process.stdout.rows}`);
say(process.stdout.columns > 0, "the screen reports its width", `columns=${process.stdout.columns}`);

if (process.stdout.rows === 0 || process.stdout.columns === 0) {
  console.log("\nVERDICT: the screen reports no geometry. The picker falls back to 80x24 and may");
  console.log("place its block oddly. Resize the terminal, or set COLUMNS/LINES.\n");
  process.exit(1);
}

console.log("\nVERDICT: every layer is live here. Type `@` in the playground and the block should paint —");
console.log("it makes its own room by scrolling, so a prompt on the bottom row is not a problem.\n");

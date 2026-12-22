#!/usr/bin/env node
// Coverage gate: every SOURCE file changed by a PR must end at 100% line coverage.
// CI runs the base-revision copy of this script (`git show BASE:scripts/coverage-gate.mjs`),
// so a fork cannot weaken its own gate. Tests/fixtures/docs are exempt by scope,
// not by threshold. See CONTRIBUTING.md, "Ground rules" #2.
//
// Import-only exemption: a changed file whose diff touches nothing but
// module-routing statements (`import … from "…"`, `export … from "…"`,
// `import "…"`) plus blank lines is SKIPPED — the gate demands full coverage
// for code you write; re-routed imports are not code you wrote. The exemption
// compares each revision with its routing statements stripped: if the
// remainders are identical, the file's logic did not change. Any real changed
// line (including one inside a `version: "…"` bump or a new export body)
// restores the full gate. The gate script itself, and the workflow that pins
// it to the base revision, are the governance record — changes ride the PR
// description prominently, never silently.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const base = process.argv[2] ?? process.env.BASE_SHA;
if (!base) {
  console.error("usage: coverage-gate.mjs <base-sha>");
  process.exit(2);
}

const changed = execFileSync("git", ["diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);

// Source scope: packages/<pkg>/src/**, TypeScript, still present, not declaration output.
const targets = changed.filter(
  (f) =>
    /^packages\/[^/]+\/src\/.+\.tsx?$/.test(f) &&
    !f.endsWith(".d.ts") &&
    existsSync(f),
);

if (targets.length === 0) {
  console.log("coverage-gate: no changed source files under packages/*/src — nothing to gate.");
  process.exit(0);
}

// Walk the file from `start`, collecting one statement up to its terminating
// `;` (brace-depth exactly 0, capped at 40 lines). Returns the index AFTER the
// statement when the statement is pure module routing — an `import "…";`,
// or an `import|export …` that ENDS with its `from "…"` specifier (a routing
// statement never assigns, so nothing else ends that way). Anything else —
// `export const …`, a function, a non-routing `export { … };` — is content:
// return null and the caller re-emits it line by line.
function routingStatementEnd(lines, start) {
  let depth = 0;
  let statement = "";
  for (let j = start; j < Math.min(lines.length, start + 40); j++) {
    for (const ch of lines[j]) {
      if (ch === "{" || ch === "(" || ch === "[") depth++;
      else if (ch === "}" || ch === ")" || ch === "]") depth--;
    }
    statement += ` ${lines[j].trim()}`;
    if (depth === 0 && /;\s*$/.test(lines[j].trim())) {
      const single = statement.replace(/\s+/g, " ").trim();
      // Hardening: a routing statement never assigns or calls, so nothing
      // legitimate contains `(`, `)` or `=` before its final `from`. Without
      // this, a semicolon-less routing head followed by real code and closed
      // by a genuine routing statement collapses the whole region into one
      // "routing" statement — stripping uncovered code as imports.
      const routing =
        /^import\s*["'][^"']+["'];?$/.test(single) ||
        (/^(?:import|export)\b/.test(single) &&
          /\bfrom\s*["'][^"']+["'];?$/.test(single) &&
          !/[()=]/.test(single.slice(0, single.lastIndexOf("from "))));
      return routing ? j + 1 : null;
    }
  }
  return null; // unterminated or oversized: treat as content (conservative)
}

// The file's content signature: every line that is neither blank nor part of a
// module-routing statement. Import-only diffs leave this unchanged.
function contentSignature(text) {
  const lines = text.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed === "") {
      i++;
      continue;
    }
    if (/^(?:import|export)\b/.test(trimmed)) {
      const end = routingStatementEnd(lines, i);
      if (end !== null) {
        i = end;
        continue;
      }
    }
    out.push(lines[i].trimEnd());
    i++;
  }
  return out;
}

// True when the file's logic is byte-identical across the PR once routing
// statements are stripped — i.e. every changed line is an import re-route or a
// blank continuation. A file absent from the base is NEW code: never exempt.
function isImportOnly(file, base) {
  let baseText;
  try {
    baseText = execFileSync("git", ["show", `${base}:${file}`], { encoding: "utf8" });
  } catch {
    return false;
  }
  const before = contentSignature(baseText);
  const after = contentSignature(readFileSync(file, "utf8"));
  return (
    before.length === after.length &&
    before.every((line, idx) => line === after[idx])
  );
}

const failures = [];
const rows = [];
const skipped = [];
const missingSummaries = new Set();

for (const file of targets) {
  if (isImportOnly(file, base)) {
    skipped.push(file);
    continue;
  }
  const pkg = file.split("/")[1];
  const summaryPath = join("packages", pkg, "coverage", "coverage-summary.json");
  if (!existsSync(summaryPath)) {
    missingSummaries.add(pkg);
    failures.push(`${file} — no coverage summary for packages/${pkg} (did its tests run with --coverage?)`);
    continue;
  }
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  const entry = Object.entries(summary).find(
    ([key]) => key !== "total" && key.replaceAll("\\", "/").endsWith(`/${file}`),
  );
  if (!entry) {
    failures.push(`${file} — never imported by any test (absent from coverage)`);
    continue;
  }
  const { lines, functions, branches } = entry[1];
  rows.push({ file, lines: lines.pct, functions: functions.pct, branches: branches.pct });
  if (lines.pct !== 100) {
    failures.push(`${file} — line coverage ${lines.pct}% (gate: 100). Cover the changed file fully.`);
  }
}

console.log("coverage-gate — changed source files:");
for (const r of rows) {
  console.log(
    `  lines ${String(r.lines).padStart(6)}%  functions ${String(r.functions).padStart(6)}%  branches ${String(r.branches).padStart(6)}%  ${r.file}`,
  );
}
for (const f of skipped) {
  console.log(`  import-only — skipped (re-routed imports are not code)  ${f}`);
}

if (missingSummaries.size > 0) {
  console.log(
    `coverage-gate: packages without a summary: ${[...missingSummaries].join(", ")}`,
  );
}

if (failures.length > 0) {
  console.error("\ncoverage-gate FAILED:");
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("\ncoverage-gate PASSED — every genuinely-changed source file is 100% line-covered.");

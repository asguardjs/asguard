#!/usr/bin/env node
// Coverage gate: every SOURCE file changed by a PR must end at 100% line coverage.
// CI runs the base-revision copy of this script (`git show BASE:scripts/coverage-gate.mjs`),
// so a fork cannot weaken its own gate. Tests/fixtures/docs are exempt by scope,
// not by threshold. See CONTRIBUTING.md, "Ground rules" #2.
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

const failures = [];
const rows = [];
const missingSummaries = new Set();

for (const file of targets) {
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
console.log("\ncoverage-gate PASSED — every changed source file is 100% line-covered.");

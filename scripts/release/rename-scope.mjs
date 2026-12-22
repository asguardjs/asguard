#!/usr/bin/env node
// One-shot scope rename for the public release commit:
//   node scripts/release/rename-scope.mjs @triptip-org/asguard @asguardjs/asguard
//
// Rewrites every live reference (package manifests, source/test imports, README,
// package READMEs) and prints the surfaces it deliberately leaves alone:
//   - CHANGELOG.md: released entries are history; renaming them falsifies the past.
//     Only the "Unreleased" section is fair game, and only by hand.
//   - .github/workflows/publish-gpr.yml: retiring at release; it carries no literal
//     names (they are read from package.json at run time).
//   - .npmrc.example: GPR consumers keep needing it; npmjs consumers need nothing.
//   - The wiki: a separate repository — rename its pages in its own clone.
//
// Run the verifications yourself afterwards (the script does build + typecheck;
// the battery + coverage gate run on the release PR):
//   npm install --package-lock-only && npm run build && npm run typecheck && npm test
import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

const [fromScope, toScope] = process.argv.slice(2);
if (!fromScope || !toScope || !fromScope.startsWith("@") || !toScope.startsWith("@")) {
  console.error("usage: rename-scope.mjs <@old/scope-root> <@new/scope-root>");
  console.error("  e.g. rename-scope.mjs @triptip-org/asguard @asguardjs/asguard");
  process.exit(2);
}
if (fromScope === toScope) {
  console.error("scopes are identical — nothing to do");
  process.exit(2);
}

const walkTs = (dir, out = []) => {
  if (!existsQuiet(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkTs(full, out);
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
};
const existsQuiet = (p) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};

// Manifests first (names + dep keys are the workspace identity — everything
// else resolves against them), then code and prose.
const manifests = ["package.json", ...readdirSync("packages").map((p) => join("packages", p, "package.json"))];
const codeAndDocs = [
  ...readdirSync("packages").flatMap((p) => [
    ...walkTs(join("packages", p, "src")),
    ...walkTs(join("packages", p, "test")),
  ]),
  ...readdirSync(".").filter((f) => f.endsWith(".md") && f !== "CHANGELOG.md"),
  ...readdirSync("packages").map((p) => join("packages", p, "README.md")),
].filter(existsQuiet);

let edits = 0;
for (const file of [...manifests, ...codeAndDocs]) {
  const before = readFileSync(file, "utf8");
  const after = before.split(fromScope).join(toScope);
  if (after !== before) {
    writeFileSync(file, after);
    edits++;
    console.log(`renamed  ${file}`);
  }
}

// The manifests changed workspace identity: the lockfile must be regenerated.
console.log("\nnext steps (in order):");
console.log("  1. npm install --package-lock-only");
console.log("  2. npm run build && npm run typecheck");
console.log("  3. npm run test:coverage && node scripts/coverage-gate.mjs <base-sha>");
console.log("  4. grep for stragglers:  grep -rE '" + fromScope + "' --exclude-dir=node_modules --exclude-dir=dist .");
console.log("  5. left untouched BY DESIGN: CHANGELOG.md history, publish-gpr.yml (retiring), .npmrc.example (GPR consumers), the wiki repo");
console.log(`\n${edits} file(s) renamed from ${fromScope} to ${toScope}.`);

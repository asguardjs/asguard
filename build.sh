#!/bin/bash
# asguard → GitHub Packages → Triptip integration.
# Mirrors libs/common/build.sh: build → publish to GPR → install the fresh
# version into the consuming Triptip services.
#
# KEY (never committed): the GitHub Packages PAT lives in ./.npmrc — gitignored,
# same slot Triptip's root .gitignore reserves (line 12). Either paste a PAT with
# write:packages into .npmrc, or export GITHUB_PACKAGES_TOKEN and this script
# generates .npmrc from .npmrc.example.
#
# Env overrides:
#   TRIPTIP_DIR        Triptip monorepo root        (default: ../triptip)
#   ASGUARD_CONSUMERS  space-separated consumer dirs relative to TRIPTIP_DIR
#                      (default: "services/agent-service" — the design's first consumer)
#   GITHUB_PACKAGES_TOKEN  PAT with write:packages (publish) / read:packages (install)

set -euo pipefail
cd "$(dirname "$0")"
ASGUARD_ROOT="$(pwd)"
# The real repo root, even from a linked worktree (../client and ../triptip are
# siblings of the MAIN checkout, not of a .claude/worktrees/* path).
_git_common="$(cd "$(git rev-parse --git-common-dir)" && pwd -P)"
MAIN_ROOT="$(dirname "$_git_common")"
MAIN_ROOT="${MAIN_ROOT:-$ASGUARD_ROOT}"
TRIPTIP_DIR="${TRIPTIP_DIR:-$MAIN_ROOT/../triptip}"
CONSUMERS="${ASGUARD_CONSUMERS:-services/agent-service}"
# Full package-name suffixes after "@triptip-org/". Directory = the name with the
# leading "asguard-" stripped (the umbrella package "asguard" lives in packages/asguard).
NAMES=(asguard asguard-core asguard-embeddings-google asguard-decisions-google asguard-decisions-openai)

echo "── key ──────────────────────────────────────────────────────────────"
# Resolution order (first hit wins):
#   1. ./.npmrc                 — asguard-local copy (gitignored, already sourced)
#   2. $TRIPTIP_DIR/.npmrc      — triptip monorepo root
#   3. $TRIPTIP_DIR/client/.npmrc — triptip client dir (has the PAT)
#   4. ../client/.npmrc         — sibling client spelling
#   5. ~/.npmrc                 — ambient global auth
#   6. $GITHUB_PACKAGES_TOKEN   — generated from .npmrc.example
# Only the two GitHub-Packages lines are carried into ./.npmrc (gitignored) —
# never a source file's default-registry override.
KEY_LINE_SCOPE='@triptip-org:registry='
KEY_LINE_TOKEN='//npm.pkg.github.com/:_authToken='
if [ -f .npmrc ] && grep -q "$KEY_LINE_TOKEN" .npmrc; then
  echo "key: ./.npmrc (gitignored, already sourced)"
else
  SOURCED_FROM=""
  for candidate in "$TRIPTIP_DIR/.npmrc" "$TRIPTIP_DIR/client/.npmrc" \
                   "$MAIN_ROOT/../client/.npmrc" "$MAIN_ROOT/../.npmrc" "$HOME/.npmrc"; do
    if [ -f "$candidate" ] && grep -q "$KEY_LINE_TOKEN" "$candidate"; then
      { grep "^$KEY_LINE_SCOPE" "$candidate" || echo "${KEY_LINE_SCOPE}https://npm.pkg.github.com"; } > .npmrc
      grep "^$KEY_LINE_TOKEN" "$candidate" >> .npmrc
      SOURCED_FROM="$candidate"
      break
    fi
  done
  if [ -z "$SOURCED_FROM" ] && [ -n "${GITHUB_PACKAGES_TOKEN:-}" ]; then
    sed "s|\${GITHUB_PACKAGES_TOKEN}|${GITHUB_PACKAGES_TOKEN}|" < .npmrc.example > .npmrc
    SOURCED_FROM="GITHUB_PACKAGES_TOKEN (generated from .npmrc.example)"
  fi
  if [ -z "$SOURCED_FROM" ]; then
    echo "ERROR: no GitHub Packages token found."
    echo "Looked in: ./.npmrc, \$TRIPTIP_DIR/.npmrc, \$TRIPTIP_DIR/client/.npmrc,"
    echo "           ../client/.npmrc, ~/.npmrc — and \$GITHUB_PACKAGES_TOKEN is unset."
    echo "Fix: paste a PAT with write:packages into one of those .npmrc files,"
    echo "or export GITHUB_PACKAGES_TOKEN."
    exit 1
  fi
  echo "key: ./.npmrc (gitignored) — sourced from $SOURCED_FROM"
fi

echo "── build ────────────────────────────────────────────────────────────"
npm run build

echo "── version + publish ────────────────────────────────────────────────"
# repeatable integration: each run bumps the patch version (npm publish
# refuses to republish the same version). Bumps stay uncommitted — the
# operator commits them (or reverts) after the run.
for name in "${NAMES[@]}"; do
  dir="packages/$name"; [ "$name" = "asguard" ] || dir="packages/${name#asguard-}"
  echo "publishing @triptip-org/$name …"
  (cd "$dir" && npm version patch --no-git-tag-version && npm publish)
done

echo "── install into Triptip ─────────────────────────────────────────────"
if [ ! -d "$TRIPTIP_DIR" ]; then
  echo "ERROR: Triptip monorepo not found at $TRIPTIP_DIR"
  echo "Set TRIPTIP_DIR=<path to the triptip monorepo> and re-run."
  exit 1
fi
PKG_ARGS=()
for name in "${NAMES[@]}"; do
  PKG_ARGS+=("@triptip-org/$name@latest")
done
# Install from the monorepo ROOT with npm workspaces (--workspace) — Triptip's
# root package.json declares workspaces, so deps hoist to root node_modules and
# every service resolves them by walking up. Auth: the operator's ambient
# ~/.npmrc (the token that already installs agent-service's other GPR
# packages). Do NOT override NPM_CONFIG_USERCONFIG here — a narrower token
# (e.g. the client repo's) cannot see agent-service's packages, and GitHub
# Packages masks that as a 404.
cd "$TRIPTIP_DIR"

# Scoped routing: without this line npm resolves brand-new @triptip-org/*
# packages against registry.npmjs.org (existing deps survive on lockfile-pinned
# GPR URLs — new ones don't have that luxury). Creates $TRIPTIP_DIR/.npmrc
# (gitignored by the triptip root) from the operator's ambient npmrc + the line.
if [ ! -f "$TRIPTIP_DIR/.npmrc" ]; then
  if [ -f "$HOME/.npmrc" ]; then cp "$HOME/.npmrc" "$TRIPTIP_DIR/.npmrc"; else cp .npmrc "$TRIPTIP_DIR/.npmrc"; fi
fi
grep -q "@triptip-org:registry=" "$TRIPTIP_DIR/.npmrc" || \
  echo "@triptip-org:registry=https://npm.pkg.github.com" >> "$TRIPTIP_DIR/.npmrc"
echo "routing: $TRIPTIP_DIR/.npmrc routes @triptip-org/* to GitHub Packages"

WS_ARGS=()
for consumer in $CONSUMERS; do WS_ARGS+=(--workspace "$consumer"); done
echo "installing into workspace(s): $CONSUMERS …"
npm install "${PKG_ARGS[@]}" "${WS_ARGS[@]}"
for consumer in $CONSUMERS; do
  echo "building $consumer …"
  npm run build --workspace "$consumer"
done

echo "── done ─────────────────────────────────────────────────────────────"
echo "asguard published and installed. Version bumps in packages/*/package.json"
echo "are uncommitted — commit them (or revert) as you see fit."
echo "Next: wire the guard into the consumer (BaseAgent) — see docs/design.md §Integration points."

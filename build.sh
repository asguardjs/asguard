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
TRIPTIP_DIR="${TRIPTIP_DIR:-$ASGUARD_ROOT/../triptip}"
CONSUMERS="${ASGUARD_CONSUMERS:-services/agent-service}"
PACKAGES=(core embeddings-google embeddings-openai decisions-google decisions-openai)

echo "── key ──────────────────────────────────────────────────────────────"
if [ -z "${GITHUB_PACKAGES_TOKEN:-}" ] && [ ! -f .npmrc ]; then
  echo "ERROR: no GitHub Packages token found."
  echo "asguard publishes to and installs from npm.pkg.github.com — the key must"
  echo "stay out of git. Provide it one of two ways:"
  echo "  1. export GITHUB_PACKAGES_TOKEN=<PAT with write:packages>"
  echo "     (this script generates ./.npmrc from .npmrc.example — gitignored)"
  echo "  2. cp .npmrc.example .npmrc   # then paste your PAT into it"
  exit 1
fi
if [ -n "${GITHUB_PACKAGES_TOKEN:-}" ]; then
  # regenerate only when the file is absent or still holds no real token
  if [ ! -f .npmrc ] || ! grep -q "_authToken" .npmrc; then
    sed "s|\${GITHUB_PACKAGES_TOKEN}|${GITHUB_PACKAGES_TOKEN}|" \
      < .npmrc.example > .npmrc
    echo "generated .npmrc from .npmrc.example (gitignored — never commit)"
  fi
fi
echo "key: ./.npmrc (gitignored)"

echo "── build ────────────────────────────────────────────────────────────"
npm run build

echo "── version + publish ────────────────────────────────────────────────"
# repeatable integration: each run bumps the patch version (npm publish
# refuses to republish the same version). Bumps stay uncommitted — the
# operator commits them (or reverts) after the run.
for p in "${PACKAGES[@]}"; do
  echo "publishing @triptip-org/asguard-$p …"
  (cd "packages/$p" && npm version patch --no-git-tag-version && npm publish)
done

echo "── install into Triptip ─────────────────────────────────────────────"
if [ ! -d "$TRIPTIP_DIR" ]; then
  echo "ERROR: Triptip monorepo not found at $TRIPTIP_DIR"
  echo "Set TRIPTIP_DIR=<path to the triptip monorepo> and re-run."
  exit 1
fi
PKG_ARGS=()
for p in "${PACKAGES[@]}"; do
  PKG_ARGS+=("@triptip-org/asguard-$p@latest")
done
# NOTE: no global --registry flag (common's script uses one) — the scoped
# registry line in .npmrc routes @triptip-org/* to GitHub Packages while
# everything else in the consumer keeps resolving from npmjs. The token
# reaches the install via NPM_CONFIG_USERCONFIG pointing at the same file.
for consumer in $CONSUMERS; do
  echo "installing into $consumer …"
  NPM_CONFIG_USERCONFIG="$ASGUARD_ROOT/.npmrc" \
    npm install "${PKG_ARGS[@]}" --prefix "$TRIPTIP_DIR/$consumer"
  echo "building $consumer …"
  npm run build --prefix "$TRIPTIP_DIR/$consumer"
done

echo "── done ─────────────────────────────────────────────────────────────"
echo "asguard published and installed. Version bumps in packages/*/package.json"
echo "are uncommitted — commit them (or revert) as you see fit."
echo "Next: wire the guard into the consumer (BaseAgent) — see docs/design.md §Integration points."

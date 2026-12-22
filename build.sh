#!/bin/bash
# asguard → Triptip integration: build the workspaces, then install the
# published @asguardjs/* packages from npmjs into the consuming Triptip
# services. Public packages need no auth and no .npmrc — npmjs is the
# default registry.
#
# The private-phase GitHub Packages loop (build → publish @triptip-org/* to
# GPR behind a PAT → install the fresh version) retired at the 0.2.0 public
# release: publishes now go through .github/workflows/publish-npm.yml (OIDC
# trusted publishing), and the packages GPR served freeze at ≤ 0.1.x. The
# PAT/key resolution and `npm publish` sections were removed with it.
#
# Env overrides:
#   TRIPTIP_DIR        Triptip monorepo root        (default: ../triptip)
#   ASGUARD_CONSUMERS  space-separated consumer dirs relative to TRIPTIP_DIR
#                      (default: "services/agent-service" — the design's first consumer)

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
# Full package-name suffixes after "@asguardjs/". Directory = the name with the
# leading "asguard-" stripped (the umbrella package "asguard" lives in packages/asguard).
NAMES=(asguard asguard-core asguard-embeddings-google asguard-decisions-google asguard-decisions-openai)

echo "── build ────────────────────────────────────────────────────────────"
npm run build

echo "── install into Triptip ─────────────────────────────────────────────"
if [ ! -d "$TRIPTIP_DIR" ]; then
  echo "ERROR: Triptip monorepo not found at $TRIPTIP_DIR"
  echo "Set TRIPTIP_DIR=<path to the triptip monorepo> and re-run."
  exit 1
fi
PKG_ARGS=()
for name in "${NAMES[@]}"; do
  PKG_ARGS+=("@asguardjs/$name@latest")
done
# Install from the monorepo ROOT with npm workspaces (--workspace) — Triptip's
# root package.json declares workspaces, so deps hoist to root node_modules and
# every service resolves them by walking up. No auth: public packages resolve
# against registry.npmjs.org by default, so no .npmrc routing is written.
cd "$TRIPTIP_DIR"

WS_ARGS=()
for consumer in $CONSUMERS; do WS_ARGS+=(--workspace "$consumer"); done
echo "installing into workspace(s): $CONSUMERS …"
npm install "${PKG_ARGS[@]}" "${WS_ARGS[@]}"
for consumer in $CONSUMERS; do
  echo "building $consumer …"
  npm run build --workspace "$consumer"
done

echo "── done ─────────────────────────────────────────────────────────────"
echo "@asguardjs/* installed from npmjs into: $CONSUMERS"
echo "Next: wire the guard into the consumer (BaseAgent) — see docs/design.md §Integration points."

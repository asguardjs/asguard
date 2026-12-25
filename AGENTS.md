# AGENTS.md — working rules for asguard contributors

asguard is purpose-scoping guardrails for LLM agents: a tiered, fail-open gate
that deflects out-of-scope requests before they reach your model.

Read alongside this file: [CONTRIBUTING.md](CONTRIBUTING.md) (PR process),
[SECURITY.md](SECURITY.md) (disclosure — never a public issue),
[ROADMAP.md](ROADMAP.md) (direction), and the
[wiki](https://github.com/asguardjs/asguard/wiki/Home) (architecture and
per-package guides). This file governs how to work in the repo.

## Package map

| Directory | npm package | What it is |
|---|---|---|
| `packages/core` | `@asguardjs/asguard-core` | The engine: orchestrator, cascade legs, scorer, drift, types. Zero dependencies, ports-only. |
| `packages/asguard` | `@asguardjs/asguard` | The front door: `createAsguard()` arms the full cascade with Google providers, in-memory stores, and shadow mode. |
| `packages/embeddings-google` | `@asguardjs/asguard-embeddings-google` | Encoder leg over `gemini-embedding-001`. |
| `packages/embeddings-openai` | `@asguardjs/asguard-embeddings-openai` | Encoder leg over `text-embedding-3-small`. |
| `packages/decisions-google` | `@asguardjs/asguard-decisions-google` | Judge leg over `gemini-decision-1`, calibrated. |
| `packages/decisions-openai` | `@asguardjs/asguard-decisions-openai` | Judge leg, strict structured output; its `p` is self-reported confidence, not calibrated. |
| `packages/storage-pg` | `@asguardjs/asguard-storage-pg` | Postgres/pgvector stores via `createPgStores()`. |
| `packages/nestjs` | `@asguardjs/asguard-nestjs` | `AsguardModule.forRoot()`, `TopicGuardService`, and the operator admin API (OpenAPI-documented). |
| `packages/anchors-generic` | `@asguardjs/asguard-anchors-generic` | Starter anchors: universal-in social + universal-out perimeter. |
| `packages/anchors-travel` | `@asguardjs/asguard-anchors-travel` | Travel-domain anchors: flights, hotels, day planning, billing. |
| `packages/anchors-hr` | `@asguardjs/asguard-anchors-hr` | HR-domain anchors (format-proving). |
| `packages/anchors-account-management` | `@asguardjs/asguard-anchors-account-management` | Account-management anchors (format-proving). |
| `packages/bench` | `@asguardjs/asguard-bench` | Operator-run benchmark harness: asguard vs `@openai/guardrails` on a labeled corpus. |

## Dev loop

```bash
npm ci
npm run build        # all 13 packages, dependency order
npm run typecheck    # strict, includes tests
npm test             # the battery — full suite
```

The pg-backed suites are part of the gate. Locally, run them the way CI does —
two containers (pgvector needs the extension, plain Postgres proves graceful
degradation without it):

```bash
docker run -d --name asguard-pgvector -p 5432:5432 -e POSTGRES_PASSWORD=asguard pgvector/pgvector:pg16
docker run -d --name asguard-pg-plain -p 5433:5432 -e POSTGRES_PASSWORD=asguard postgres:17
ASGUARD_PG_TEST_URL='postgres://postgres:asguard@localhost:5432/postgres' \
ASGUARD_PG_NOEXT_URL='postgres://postgres:asguard@localhost:5433/postgres' npm test
```

Without those URLs the pg suites skip loudly — they still pass, but confirm the
skip count before believing a green run covered them, and do not bypass `npm
test` with a bare `npx vitest run`: storage-pg's vitest config requires
non-parallel file execution, which a root-level bare run bypasses.

Engines floor is Node ≥ 22; CI tests Node 24 and 26.

## PR gates (enforced, not aspirational)

- **Coverage:** every file under `packages/*/src/` your PR changes must end at
  100% line coverage — the gate is per changed file; tests, fixtures, and docs
  are exempt.
- **Signed commits:** the `main` ruleset rejects unsigned commits.
- **Conventional commits** (`feat(core): …`, `fix(storage-pg): …`) — the
  changelog is assembled from them.
- **No version bumps in feature PRs.** Versions move in exactly two places: the
  publish workflow's post-publish bumps PR (after a real publish lands), and an
  explicit `chore(release)` prep PR when main's manifests have fallen into sync
  with npmjs — otherwise every dispatch skips all-"already published".
- **Tests observed failing first:** behavior changes carry a test you watched
  fail, then pass.
- One maintainer review (CODEOWNERS).

## Invariants (looks like a mistake; isn't)

- **Core stays zero-dependency.** New capability goes behind a port in core or
  into an adapter package — never as a core dependency.
- **Fail-open is semantic.** Any guard failure degrades to allow + logged,
  never to a broken consumer app. A fix that turns a guard error into a throw
  is a regression, not a hardening.
- **Shadow-first.** `shadow` is the default mode: every verdict logged, nothing
  blocks. Enforcement is an explicit operator action, never a deploy artifact.
- **The admin API has no auth by design.** It is operator-internal; proposals
  to "add auth to the library" are out of scope — securing the mounted surface
  is the consumer's documented responsibility.
- **Comment blocks stay ≤ 3 lines.** Narration lives in docs, not code.
- **No secrets, ever.** Push protection blocks pushed tokens; provider keys are
  consumer configuration, never test fixtures.
- **CI never calls providers.** Anything needing provider API keys (bench,
  calibration) is operator-run, with keys from the environment.

## Release mechanics

`.github/workflows/publish-npm.yml` publishes `@asguardjs/*` to npmjs.com via
OIDC trusted publishing on Node 26, and owns the post-publish version bumps.
The old GitHub Packages loop is retired; GPR serves nothing newer than
0.1.x — treat it as history, not a registry.

## Where to look

Every package directory has its own `AGENTS.md` with that package's entry
points, ports, and traps — agents read the nearest one first. Repo-wide rules
live only in this file.

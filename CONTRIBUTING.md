# Contributing

Thanks for wanting to improve asguard. The short version: **fork → branch → PR**;
direct pushes to this repository are not possible for outside contributors.

## Ground rules (enforced, not aspirational)

1. **Signed commits only.** The `main` ruleset rejects unsigned commits. Sign with
   SSH (`git config gpg.format ssh` + a signing key added to your GitHub account)
   or GPG, or commit through GitHub's web editor (web-signed).
2. **Full line coverage on code you touch.** Every file under `packages/*/src/`
   that your PR changes must end at **100% line coverage** — the `Coverage gate`
   check enforces it per changed file (tests, fixtures, and docs are exempt).
   We hold the same bar ourselves.
3. **No secrets, ever.** Push protection is on: a pushed token blocks the push.
   Provider keys are consumer configuration, never test fixtures.
4. **One review.** All changes require the maintainer's approval
   (CODEOWNERS); the maintainer may also request changes on any PR.
5. **Conventional commits** (`feat(core): …`, `fix(storage-pg): …`,
   `chore(asguard): …`) — the changelog is assembled from them.

## The developer loop

```bash
git clone --recurse-submodules git@github.com:<you>/asguard.git   # fork remote
cd asguard && npm ci

npm run build          # all 13 packages
npm run typecheck      # strict, includes tests
npm test               # full battery — pg suites skip loudly without a database
```

The pg-backed suites are part of the PR gate; run them locally the same way CI does:

```bash
docker run -d --name asguard-pgvector -p 5432:5432 -e POSTGRES_PASSWORD=asguard pgvector/pgvector:pg16
docker run -d --name asguard-pg-plain -p 5433:5432 -e POSTGRES_PASSWORD=asguard postgres:17
ASGUARD_PG_TEST_URL='postgres://postgres:asguard@localhost:5432/postgres' \
ASGUARD_PG_NOEXT_URL='postgres://postgres:asguard@localhost:5433/postgres' npm test
```

`npm test` is the battery entrypoint (do not bypass it with a bare
`npx vitest run` — one package relies on non-parallel file execution).

## PR checklist

- [ ] Branch rebased on current `main`; conventional commit messages
- [ ] Every commit signed (verified badge on your PR)
- [ ] New/changed source files are 100% line-covered (gate is per changed file)
- [ ] Behavior changes carry tests that were observed failing first
- [ ] Public surface changes update the package README + wiki page
- [ ] `npm test` green in both arms (with and without the pg URL)

## Scope notes

- The admin API is operator-internal by design (no auth shipped) — proposals to
  "add auth to the library" are out of scope; securing the mounted surface is
  the consumer's documented responsibility.
- The core stays zero-dependency; features belong behind ports or in adapters.
- Security issues: see [SECURITY.md](SECURITY.md) — never a public issue.

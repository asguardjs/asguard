# @asguardjs/asguard-nestjs — `AsguardModule.forRoot()`, `TopicGuardService`, and the operator admin API (OpenAPI-documented).

## Entry points

- `AsguardModule.forRoot(options)` — wires the umbrella into a Nest app;
  `TopicGuardService` is the injected check surface.
- Admin API controllers, four: `GuardAdminController`, `AnchorAdminController`,
  the drift/mode surfaces (via the `ASGUARD_ADMIN` / `ASGUARD_OPTIONS` /
  `ASGUARD_WIRING` injection tokens), and `ObservabilityAdminController`
  (pg-ledger reads). DTOs in `admin-dto`.
- `buildAsguardOpenAPIDocument` — one tag per controller (`modes` / `anchors` /
  `drift` / `observability`); public surface changes update it in the same PR.

## Traps

- **The admin API has no auth by design.** It is operator-internal; proposals
  to "add auth to the library" are out of scope. Securing the mounted surface
  is the consumer's documented responsibility — a PR that adds a default
  auth layer is scope creep, not a security fix.
- This package depends on the umbrella and framework — it is the one place a
  `@nestjs/*` dependency is allowed; nothing below it may take one.
- Mode flips (`shadow` → `enforce`) through the admin API are operator actions:
  the API must never silently change enforcement on deploy.

## Tests

`npm test -w @asguardjs/asguard-nestjs` — in-memory stores, no pg containers,
no keys. Repo-wide rules: root [AGENTS.md](../../AGENTS.md).

# @asguardjs/asguard-anchors-travel — Travel-domain anchors: flights, hotels, day planning, billing.

A data package: it ships one `anchorPack: AsguardAnchorPack` and nothing else —
no code, no dependencies. Consumers load it through the umbrella's `packs:`
option; `composeAnchors` (core) merges and validates it.

## The pack contract (enforced by `composeAnchors`)

```ts
{
  id,        // namespace for cluster/row ids, /^[a-z][a-z0-9_]*$/
  version,
  license,
  quality?: { minUtterancesPerCluster },   // pack's own compose-time bar
  families: { in?: PackCluster[], benign?: PackCluster[], out?: PackCluster[] },
}
// PackCluster = { name, description?, utterances: string[] }
```

`in` = on-mission (flights, hotels, day planning, billing), `benign` = social
noise, `out` = the deflect perimeter. This is the largest pack and the reference
for domain packs — new utterances belong in an existing cluster unless the
domain itself is new.

## Tests

`npm test -w @asguardjs/asguard-anchors-travel` — pack shape and id-namespace
validation only. Repo-wide rules: root [AGENTS.md](../../AGENTS.md).

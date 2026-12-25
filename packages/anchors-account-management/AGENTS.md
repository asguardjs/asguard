# @asguardjs/asguard-anchors-account-management — Account-management anchors (format-proving).

A data package: it ships one `anchorPack: AsguardAnchorPack` and nothing else —
no code, one type-only dependency (core's `AsguardAnchorPack` interface).
Consumers load it through the umbrella's `packs:`
option; `composeAnchors` (core) merges and validates it.

**Format-proving pack — the smallest reference implementation of the pack
format.** Copy its structure when writing a new domain pack, not the travel
pack's size.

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

`in` = on-mission (the user's own account/credits), `benign` = social noise.
**In-only by design** — the single no-out compose warning is expected and
pinned in this pack's test; `out` coverage comes from a generic pack or the
consumer's own anchors.

## Tests

`npm test -w @asguardjs/asguard-anchors-account-management` — pack shape and
id-namespace validation only. Repo-wide rules: root [AGENTS.md](../../AGENTS.md).

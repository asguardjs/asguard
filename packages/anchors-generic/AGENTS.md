# @asguardjs/asguard-anchors-generic — Starter anchors: universal-in social + universal-out perimeter.

A data package: it ships one `anchorPack: AsguardAnchorPack` and nothing else —
no code, one type-only dependency (core's `AsguardAnchorPack` interface).
Consumers load it through the umbrella's `packs:`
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

`in` = on-mission, `benign` = social/noise that must never block, `out` = the
deflect perimeter. Utterances are calibration data: thresholds are fitted on
them, so editing an utterance is a calibration change — keep additions in the
same voice as what's there.

## Tests

`npm test -w @asguardjs/asguard-anchors-generic` — pack shape and id-namespace
validation only. Repo-wide rules: root [AGENTS.md](../../AGENTS.md).

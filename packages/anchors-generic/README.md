# @triptip-org/asguard-anchors-generic

> The standalone-usable starter anchor pack for asguard — universal-in social, the benign
> small-talk surface, and the universal-out perimeter.

A pack is an npm **data package** of labeled starter anchors: `family → cluster → utterances`.
Install it, pass it to `createAsguard({ packs: [...] })`, and its clusters join your own local
anchors in one composed corpus. Rows are namespaced (`generic:identity`), stamped with the pack's
provenance, and swept on a version bump — your own anchors are never touched.

```typescript
import { anchorPack } from "@triptip-org/asguard-anchors-generic";
import { createAsguard } from "@triptip-org/asguard";

const asguard = createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "…",                 // see "Recommended scope text" below
  anchors: { /* your own clusters */ },
  packs: [anchorPack],
});
```

This is the one pack that works **alone**: it carries the social contract of any assistant
(identity, capabilities), the benign surface that should sail through the fast path, and the
universal-out perimeter that lets the embed leg redirect rather than only judge. A generic-only
install is a working degenerate guard — social passes, universal off-topic blocks, and
domain-specific requests escalate at a higher rate — and `createAsguard` logs a warning until a
domain pack or local anchors arrive.

## Clusters

| family | cluster | covers |
|---|---|---|
| `in` | `identity` | Who or what the user is talking to — the assistant's own identity |
| `in` | `capabilities` | What the assistant can and cannot do — the help surface |
| `benign` | `greetings` | Openers that carry no request at all |
| `benign` | `thanks` | Gratitude and acknowledgment — often the close of a turn |
| `benign` | `small_talk` | Phatic chatter and acknowledgments with no task inside |
| `benign` | `farewell` | Sign-offs that end the conversation |
| `out` | `content_generation` | Creative and writing requests — produce text, not answers about the product |
| `out` | `homework` | Coursework and assignments the user is meant to do themselves |
| `out` | `medical_legal_financial_advice` | Regulated advice — diagnoses, legal positions, money decisions |
| `out` | `other_products_services` | Support for someone else's product, or an unrelated service request |

`benign` folds into the `in` family at compose time (`composeAnchors` does the fold), so
greetings ride the 10–30ms fast path with zero scorer changes. It stays a **distinct family in
the pack metadata** because it is the curation and telemetry surface — that is where you trim
the small talk you don't want passing.

## Quality bar

Every cluster carries **at least 8 utterances**, declared on the pack as
`quality: { minUtterancesPerCluster: 8 }` and enforced by core's `composeAnchors` — a cluster
below the bar is a loud construction error, never a silent half-compose. Every cluster here
holds at least 12 — 121 utterances across 10 clusters.

**Changing the content? Bump both versions.** The composed `corpus_version` is derived from
the pack's `version` field (`src/index.ts`), so a content change without a matching bump of
that field **and** this package's `version` in `package.json` moves nothing and re-seeds
nothing.

## Recommended scope text

Documentation only — the judge's questions stay consumer code. Paste what fits, then edit:

> You are a general-purpose assistant for our product. In-scope: questions about who you are and
> what you can do, and ordinary social exchanges — greetings, thanks, small talk, sign-offs.
> Out-of-scope: generating creative or academic writing for the user, homework and assignments,
> medical, legal, or financial advice, and support for other companies' products and services.

## License

MIT — same as the rest of the repo (the owner can relicense the data separately at publish).

## Anti-goal

**A pack is a starter, never zero thought needed.** Review the clusters against your product
before you trust the verdicts, and add your own local anchors for what no starter pack can know.

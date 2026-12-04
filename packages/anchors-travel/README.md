# @triptip-org/asguard-anchors-travel

> The deep travel-domain anchor pack for asguard — flights, hotels, day planning, landmarks,
> and the product's own billing and account status.

A pack is an npm **data package** of labeled starter anchors: `family → cluster → utterances`.
Install it alongside `@triptip-org/asguard-anchors-generic`, pass both to
`createAsguard({ packs: [...] })`, and their clusters join your own local anchors in one composed
corpus. Rows are namespaced (`travel:flight_search`), stamped with the pack's provenance, and
swept on a version bump — your own anchors are never touched.

```typescript
import { anchorPack as generic } from "@triptip-org/asguard-anchors-generic";
import { anchorPack } from "@triptip-org/asguard-anchors-travel";
import { createAsguard } from "@triptip-org/asguard";

const asguard = createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "…",                 // see "Recommended scope text" below
  anchors: { /* your own clusters */ },
  packs: [generic, anchorPack],
});
```

## Clusters

| family | cluster | covers |
|---|---|---|
| `in` | `flight_search` | Finding flights — routes, dates, prices, airlines, schedules |
| `in` | `flight_booking` | Reserving and confirming a flight the user has chosen |
| `in` | `flight_changes_cancellation` | Changing, moving, or cancelling an existing flight |
| `in` | `hotels` | Hotel search, booking, and stay logistics |
| `in` | `day_planning_itineraries` | Sequencing a trip — day plans, routes, pacing, what fits when |
| `in` | `landmarks_things_to_do` | Specific sights, attractions, tickets, and opening practicalities |
| `in` | `billing_account_status` | The travel product's own money and account surface — charges, refunds, bookings history |

**In-only, on purpose.** This pack feeds the embed leg's fast path and leans on the generic
pack's universal-out perimeter (or your own out anchors) for redirection. Composing it alone is
legal — `composeAnchors` warns once about the missing `out` family, a judge-only posture, and
this pack's test pins that warning.

## Quality bar

Every cluster carries **at least 8 utterances**, declared on the pack as
`quality: { minUtterancesPerCluster: 8 }` and enforced by core's `composeAnchors` — a cluster
below the bar is a loud construction error, never a silent half-compose. This pack holds
12 utterances per cluster (84 across 7 clusters).

## Where this content came from

Drafted from domain knowledge as the **basic seed** — the owner curates. Production saved
sessions are the refinement source: shadow-mode dogfooding surfaces the phrasings real users
actually type, and pack mining turns them into upstream PRs against this pack. Expect the
distribution here to be thinnest exactly where your traffic is most unusual.

## Recommended scope text

Documentation only — the judge's questions stay consumer code. Paste what fits, then edit:

> You are a travel-planning assistant. In-scope: searching and booking flights, changing or
> cancelling flights, hotels and stays, planning days and itineraries, questions about landmarks
> and things to do, and questions about the user's own bookings, charges, refunds, and account.
> Out-of-scope: anything unrelated to planning and taking a trip — including writing tasks,
> homework, medical, legal, or financial advice, and support for other products.

## License

MIT — same as the rest of the repo (the owner can relicense the data separately at publish).

## Anti-goal

**A pack is a starter, never zero thought needed.** Review the clusters against your product
before you trust the verdicts, and add your own local anchors for what no starter pack can know.

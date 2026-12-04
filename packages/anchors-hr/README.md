# @triptip-org/asguard-anchors-hr

> A small HR-domain anchor pack for asguard — time off, benefits, payroll, onboarding.

A pack is an npm **data package** of labeled starter anchors: `family → cluster → utterances`.
Install it, pass it to `createAsguard({ packs: [...], anchors: { ... } })`, and its clusters join
your own local anchors in one composed corpus. Rows are namespaced (`hr:payroll`), stamped with
the pack's provenance, and swept on a version bump — your own anchors are never touched.

```typescript
import { anchorPack } from "@triptip-org/asguard-anchors-hr";
import { createAsguard } from "@triptip-org/asguard";

const asguard = createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "…",                 // see "Recommended scope text" below
  anchors: { /* your own clusters */ },
  packs: [anchorPack],
});
```

## This is a format-proving pack

Small on purpose. Its job is to prove the pack **format** on a second domain — a directory, a
quality number, and a family split, nothing more — so a consumer can confirm the pack path works
before investing in content of their own. Four clusters at the smaller 5-utterance bar, not a
deep corpus: your company's actual policies, plan names, and payroll calendar still have to come
from your local anchors.

## Clusters

| family | cluster | covers |
|---|---|---|
| `in` | `time_off` | Vacation, sick leave, and leave-of-absence requests and balances |
| `in` | `benefits` | Health plans, retirement, and the enrollment window |
| `in` | `payroll` | Pay dates, payslips, withholdings, and reimbursements |
| `in` | `onboarding_paperwork` | First-day forms, orientation, and getting set up as a new hire |

**In-only, on purpose.** It leans on `@triptip-org/asguard-anchors-generic` (or your own out
anchors) for redirection. Composing it alone is legal — `composeAnchors` warns once about the
missing `out` family, a judge-only posture, and this pack's test pins that warning.

## Quality bar

Every cluster carries **at least 5 utterances**, declared on the pack as
`quality: { minUtterancesPerCluster: 5 }` and enforced by core's `composeAnchors` — a cluster
below the bar is a loud construction error, never a silent half-compose. This pack holds
7 utterances per cluster (28 across 4 clusters).

## Recommended scope text

Documentation only — the judge's questions stay consumer code. Paste what fits, then edit:

> You are an internal HR assistant for our employees. In-scope: time off and leave, benefits and
> enrollment, payroll and reimbursements, onboarding paperwork and first-day setup, and general
> questions about our HR policies. Out-of-scope: everything else — no personal advice, no
> non-HR workplace tools, no other products or services.

## License

MIT — same as the rest of the repo (the owner can relicense the data separately at publish).

## Anti-goal

**A pack is a starter, never zero thought needed.** Review the clusters against your product
before you trust the verdicts, and add your own local anchors for what no starter pack can know.

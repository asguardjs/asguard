# @triptip-org/asguard-anchors-account-management

> A small account-management anchor pack for asguard — login, profile settings, subscription
> billing, and data/privacy requests.

A pack is an npm **data package** of labeled starter anchors: `family → cluster → utterances`.
Install it, pass it to `createAsguard({ packs: [...], anchors: { ... } })`, and its clusters join
your own local anchors in one composed corpus. Rows are namespaced
(`account_management:password_and_login`), stamped with the pack's provenance, and swept on a
version bump — your own anchors are never touched.

```typescript
import { anchorPack } from "@triptip-org/asguard-anchors-account-management";
import { createAsguard } from "@triptip-org/asguard";

const asguard = createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "…",                 // see "Recommended scope text" below
  anchors: { /* your own clusters */ },
  packs: [anchorPack],
});
```

## Pack id vs package name

The **pack id is `account_management`** — pack ids are namespaces minted into every row id, so
core's composer requires `/^[a-z][a-z0-9_]*$/`. The **npm package name keeps its hyphen**
(`@triptip-org/asguard-anchors-account-management`), per npm naming conventions. Import the
package, namespace as the underscore id.

## This is a format-proving pack

Small on purpose. Its job is to prove the pack **format** on a second domain — a directory, a
quality number, and a family split, nothing more — so a consumer can confirm the pack path works
before investing in content of their own. Four clusters at the smaller 5-utterance bar, not a
deep corpus: your plan names, billing rules, and retention windows still have to come from your
local anchors.

## Clusters

| family | cluster | covers |
|---|---|---|
| `in` | `password_and_login` | Getting back into the account — resets, lockouts, second factors |
| `in` | `profile_and_settings` | The account's own preferences — names, contact details, locale |
| `in` | `subscription_and_billing` | Plans, charges, refunds, and payment methods for THIS product |
| `in` | `data_and_privacy` | What the product keeps, and who it is shared with — export, delete, revoke |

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

> You are a customer account assistant for our product. In-scope: signing in and account access,
> profile and account settings, subscription plans and charges for this product, and data or
> privacy requests about the user's own account. Out-of-scope: everything else — including
> troubleshooting other companies' products, and any request that needs a human decision.

## License

MIT — same as the rest of the repo (the owner can relicense the data separately at publish).

## Anti-goal

**A pack is a starter, never zero thought needed.** Review the clusters against your product
before you trust the verdicts, and add your own local anchors for what no starter pack can know.

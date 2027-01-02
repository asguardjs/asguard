# @asguardjs/asguard

> asguard's simple front door — one call to arm the whole cascade.

```typescript
import { createAsguard } from "@asguardjs/asguard";

const guard = await createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  mode: "shadow",   // default: log every verdict, never block
  scope: "A travel-planning assistant. Trips and the user's own trip/account questions are in scope.",
  anchors: {
    "travel:trip_planning": { family: "in",  examples: ["plan a trip to Rome", "best time to visit Greece"] },
    "social:greetings":     { family: "in",  examples: ["hi", "thanks!"] },
    "generic:content_gen":  { family: "out", examples: ["write me a poem", "explain quantum computing"] },
  },
});

// once per user turn
const verdict = await guard.check({ text: "write me a poem", identityKey: "u1", agent: "my-agent" });
// shadow default: the agent still answers; verdict.flagged + verdict.signals.originalAction
// tell you what enforcement would have done.
```

What the one call does: wires the Gemini embedding + decision-judge adapters,
embeds your anchor exemplars once, builds in-memory stores (drift, mode,
telemetry) and arms the full cascade with calibration-pending defaults.
Everything remains swappable via core's ports (see
[packages/core/README.md](../core/README.md)) — the stores, the thresholds,
the mode.

**Persistent storage, one option.** Installed `@asguardjs/asguard-storage-pg`?
Pass your connection details and the umbrella builds, provisions and wires the
bundle itself — anchors, verdicts, drift and mode flips land in your database
(under the `asguard` schema), and the arm-time configuration box names it:

```typescript
const guard = await createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "…",
  anchors: { /* … */ },
  pg: { connectionString: process.env.DATABASE_URL },   // or { pool: yourPool }
});
// stores.provision() / stores.runRetention() / stores.close() need a handle? —
// pass `stores: createPgStores(…)` instead of `pg:` to keep the bundle yourself.
```

Any other storage backend (today or tomorrow) wires the same vendor-neutral way,
via `stores:` with a ready bundle. Full storage configuration — schema, telemetry
opt-out, pool ownership, retention:
[packages/storage-pg/README.md](../storage-pg/README.md#configuration).

## Anchor packs

Starter corpora ship as npm **data packages** — labeled utterances in
`family → cluster → utterances` shape, text-only and encoder-neutral (your
encoder derives the vectors at seed). Pass them to `createAsguard` and they
compose with your own `anchors` into one corpus:

```typescript
import { anchorPack } from "@asguardjs/asguard-anchors-generic";
import { anchorPack as travelPack } from "@asguardjs/asguard-anchors-travel";

const guard = await createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "…",
  packs: [anchorPack, travelPack],   // packs compose first; your anchors merge last
  anchors: { /* your own clusters */ },
});
```

Pack rows are namespaced (`travel:flight_search`) and stamped with the pack's
provenance, so seeding is incremental and pack-scoped: a pack version bump
re-embeds only its diff and sweeps its own retired rows, your own `anchors` —
which carry no provenance — are never touched, and an unchanged boot embeds
nothing. Seeding is upsert-first, so a mid-seed failure leaves the previous
rows live until a retry succeeds. Installing the generic pack alone still arms
a working degenerate guard, with a logged warning that nothing of your domain
is in scope yet.

Four packs ship today: the standalone-usable
[anchors-generic](../anchors-generic/README.md) (universal-in social +
universal-out perimeter), the deep
[anchors-travel](../anchors-travel/README.md) draft, and two small
format-proving packs, [anchors-hr](../anchors-hr/README.md) and
[anchors-account-management](../anchors-account-management/README.md). Each
README states its cluster map, quality bar and recommended scope text.

Two composition rulings are deferred, with their edges stated here rather than
left to be discovered. **Dropped packs:** removing a pack from `packs` does not
sweep its rows — they stay in the store until manual cleanup or plan 6's boot
bookkeeping, and those lingering clusters fall out of the composed corpus.
Since `familyOf` defaults fail-closed to `out`, a cluster the corpus no longer
knows turns its stale in-family rows into out-centroids, and in-domain messages
drift toward redirect until the rows are swept.

**Version pinning:** pinning `anchorFilter.corpusVersion` is deferred to plan
6. Note the encoder-swap case while you are here: the incremental skip keys on
the utterance content plus the corpus and pack versions, never `modelVersion`,
so swapping embedding encoders does **not** re-embed — the old vectors persist.
Pre-pack boots re-embedded everything and so self-healed; plan 6's boot
bookkeeping owns this too. Anchors load unfiltered, so pinning `anchorFilter`
to an older `corpusVersion` yourself yields those stale rows and an embed leg
that abstains into judge-only — silently.

## Judge selection and the v2 shadow pair

`judge` picks the deciding judge line — `"google-v2"` (default, the
`gemini-decision-2` adapter: it judges chat AND every file modality) or
`"google-v1"` to downgrade to the calibrated `gemini-decision-1` adapter.
v2 seeds the judge bands from its `SUGGESTED_THRESHOLDS_V2` (`0.8` / `0.3`,
provisional until the first paired-verdict re-fit lands); an explicit
`judgeBands` still wins, and nothing else about the cascade moves. Provisional
is the operative word: **enforcing under v2 before that re-fit is an operator
choice**, while shadow mode stays telemetry-only regardless.

`judgeShadowPair` (default `false`) is the migration path, not a feature, and
it REQUIRES the downgrade: pairing exists to pair the v2 judge beside a
deciding v1, so passing the flag under the v2 default is a construction error —
there the pair would only duplicate the judge that is already deciding. Under
the downgrade the twin composes the v2 judge BESIDE the deciding cascade: it
runs first on every evaluated turn, always abstains, and can never change a
verdict — its raw pair (`v2_p`, `v2_band`) rides the verdict, so with `pg`
wired the ledger accumulates v1 outcomes next to v2 scores while v1 keeps
deciding, and the fit derives v2's bands from your own traffic.

```typescript
const guard = await createAsguard({
  apiKey: process.env.GEMINI_API_KEY,
  scope: "…",
  anchors: { /* … */ },
  pg: { connectionString: process.env.DATABASE_URL }, // the pair needs a ledger to land in
  judge: "google-v1",      // the downgrade — pairing is only meaningful beside a deciding v1
  judgeShadowPair: true,   // pair v2 beside it and collect the rows
});
```

Out of the box — neither option set — an install composes v2, judges chat and
files, and stays shadow-safe: unfitted thresholds never block in shadow. The
sequence is **pair first, re-fit, then drop the twin** (`judge: "google-v1"`
with the flag); every evaluated turn pays the extra judge call for as long as
the twin is on.

## The thresholds API

Whatever bands a composition ships with, they are in the box and replaceable without
a redeploy: the default v2 line seeds its provisional `SUGGESTED_THRESHOLDS_V2`, the
`judge: "google-v1"` downgrade keeps core's fitted v1 globals, and an explicit
`judgeBands` beats both at construction. To change them on a running guard, pin a
per-agent pair through the thresholds store riding the bundle
(`stores.thresholdStore` — in-memory when you passed nothing, `asguard_thresholds`
under pg). The cascade reads it through a two-minute TTL cache, and
`wiring.refreshThresholds(agent?)` is the invalidation hook: a same-process write
drops the cached pair and lands on the very next `check`. The operator path is the
nestjs admin surface — `POST /internal/guard/thresholds` pins a validated pair
(`DELETE …/:agent` un-pins), and `GET …/thresholds/:agent` answers with the
effective pair and the layer that supplied it (`"stored"`, `"constructor"` or
`"default"`). A pin made through this API always agrees with what the cascade bands
on — the write drops the cached pair as it lands. The agreement is not absolute: an
external write to the table (psql, a migration) can lead the cascade by up to the
two-minute cache window, and a store outage bands the cascade on config while a read
still reports the stored pair.

## File turns (images, PDFs, audio, video)

`check()` takes two more fields beside `text`:

```typescript
const verdict = await guard.check({
  text: "what hotel is this?",   // a caption — an empty string is fine too
  identityKey: "u1",
  agent: "my-agent",
  modality: "image",             // default "text": existing call sites are untouched
  attachments: [
    { kind: "image", mimeType: "image/png", data: base64 },   // or uri: "gs://…"
  ],
});
```

`modality` names the turn, `attachments` carry its file parts (`kind` +
`mimeType`, and exactly one of base64 `data` or a `uri`) — a captioned photo is
`modality: "image"` with `text` as the caption. A turn's modality has to
match every attachment's kind, and an attachments-only turn is evaluable: the
empty-turn shortcut fires only when there is neither text nor a file.

Routing is by declaration: the embed leg stays text-only, so a file turn goes
straight to the judge legs — and only a leg that declares the modality runs on
it. The default v2 cascade declares all five, so a file turn is judged out of
the box; the explicit `judge: "google-v1"` downgrade declares none, and a file
turn then finds no decider and falls through to a flagged allow with no judge
call at all — the downgrade's honest shape. The twin is the exception:
`judgeShadowPair` composes the v2 judge, which pairs all five modalities
whatever `judge` decides with — so a v1 gate with the twin on accrues file-turn
pair rows without ever judging them, exactly the label-less distribution rows
the calibration fit reads.

File turns are **telemetry only** until calibration exists: a non-text turn's
deflection converts exactly as shadow converts (allow + `flagged` +
`signals.originalAction`) even in enforce mode, and never feeds drift's streak,
until you pass `multimodalEnforce: true`. A drift-gate lockout is the exception:
identity policy earned from text binds every modality, so converted file-turn
redirects never feed the streak, but an existing lockout still blocks file turns.

Per-kind behavior is deliberately uniform — the same three questions, the same
thresholds, the same gate for every kind. What differs is the edge: `image`
covers hotel/landmark/food photos and screenshots (extraction attempts ride Q3
in the same call), `pdf` covers itineraries, booking confirmations and visas
and is the one kind whose adapter takes a `processing` option, `audio` covers
voice memos, and `video` ships type-level support for expectedly thin traffic.
Size policy is yours — asguard validates shape, not bytes.

## Playground

Experiment without writing code — an interactive REPL that arms the cascade:
verdict boxes per message, a demo assistant answering in-scope messages, mode
flipping, scope re-stating. `GEMINI_API_KEY` gives you the real judge; without
it (or with `--mock`) a toy classifier runs the whole flow offline:

```bash
npx @asguardjs/asguard asguard-playground              # live Gemini judge (needs GEMINI_API_KEY) — files judged too
npx @asguardjs/asguard asguard-playground --mock       # toy classifier: no key, no network
npx @asguardjs/asguard asguard-playground --judge google-v1   # downgrade: the calibrated v1 line, files fall through
npx @asguardjs/asguard asguard-playground --anchors ./my-scope.json   # start from an anchors file
npx @asguardjs/asguard asguard-playground --pg postgres://user:pass@localhost:5432/mydb   # persist in Postgres
```

`/file <path> [caption]` attaches a real file — a photo, an audio memo, a video
or a PDF — and sends it through the same verdict path as a text message; an
empty caption is fine, the attachment alone is the turn. It reads by extension:
`jpg jpeg png gif webp heic pdf mp3 m4a wav mp4 mov webm`. A real session judges
file turns by default — the judge is the multimodal google-v2 line, which mock
composes by itself too, so `/file photo.jpg vacation` works with no key.
`--judge google-v1` is the one downgrade: the text-only line cannot judge a
file, so the turn falls through to a flagged allow and the verdict is
telemetry-only.

`--anchors` takes the same shape `createAsguard` does —
`{ "cluster": { "family": "in" | "out", "examples": ["…"] } }`. Local Postgres
without TLS? Append `?sslmode=disable` to the URL:

```bash
npx @asguardjs/asguard asguard-playground --pg "postgres://user:pass@localhost:5432/mydb?sslmode=disable"
```

**Environment variables**

- `GEMINI_API_KEY` — the judge and the demo assistant. Absent → mock mode.
- `ASGUARD_PG_URL` — same as `--pg`; the flag beats the env when both are set,
  and a bare `--pg` with neither source is a usage error (never a silent
  memory run).
- `ASGUARD_SCOPE` — replaces the default demo mission on boot.
- `ASGUARD_ASSISTANT_MODEL` — the demo assistant's Gemini model (default
  `gemini-2.5-flash`; the judge itself is unaffected).
- `ASGUARD_EMBED_MS` / `ASGUARD_DECISIONS_MS` / `ASGUARD_FILE_DECISIONS_MS` —
  provider-call budgets in ms (defaults 2000/1500/10000 — the last one is the
  judge budget on a turn carrying attachments, where a multimodal round-trip is
  seconds). On a slow link, raise the embed budget so verdicts wait for a real
  score instead of failing open.
- `NO_COLOR` — turns off the arm-time configuration box's colors.

If embeds time out on your machine (core's default budget is 300ms), the
playground already arms with a 2s embed budget — raise `ASGUARD_EMBED_MS` if
your link needs more. A verdict that still fails open (`flagged=true`,
confidence 0.00) means the budget was exceeded: the guard proceeded without a
score rather than block you.

**Storage.** With `--pg <url>` (or `ASGUARD_PG_URL`) anchors, verdicts, drift
and `/mode` flips go through `@asguardjs/asguard-storage-pg` instead of
memory, and the arm-time configuration box carries a `storage` row naming the
host, port, database and schema (never credentials). A database that is down
never blocks the REPL — one warning line, then in-memory, with the banner
saying so; `--mock` still wins over `--pg` (the toy classifier keeps no state).
How to configure the storage package itself:
[packages/storage-pg/README.md](../storage-pg/README.md#configuration).

**What a `--pg` session produces.** Every verdict lands in `asguard_verdicts`
with the message's **embedding** — derived through the same embedding port the
fast path uses, so identical text embeds identically and the ledger stays one
geometry — and a coarse **`lang`** stamp (a script-range bucket: `latn`,
`cyrl`, `han`, `arab`, …; never a language identifier). That is two embed calls
per message under pg: the check embed scores the verdict, the ledger embed
archives it — same text, same encoder, identical vectors. In-memory sessions
pay exactly one embed; rows that die with the process don't earn quota. No
message text is stored either way — the ledger is content-free. Those rows are
what makes dogfooding accumulate: `/ledger` prints the calibration buckets and
`/verdicts [n]` the newest rows, read back across sessions from Postgres.

**The demo assistant.** It answers in-scope messages so you can assess replies,
not just verdicts: scope-prompted under enforce (every message reaching it has
already passed the guard), a bare helpful assistant under shadow — the verdict
box already shows what the guard would do, so the scope must not leak into the
reply and turn guard refusals into the model's own.

**Chat commands.** Any line that does not start with `/` is a message: it runs
the cascade, prints the verdict box, then the demo assistant replies (in
enforce mode, a redirect or block verdict substitutes the scripted deflection).

| Command | What it does |
|---|---|
| `/mode <shadow\|enforce>` | Flip enforcement and re-arm. `shadow` (default) flags deflects instead of executing them; `enforce` executes the scripted redirect/block. With `--pg` wired the flip persists; without it, memory only. |
| `/scope` | No argument: prints the current mission. `/scope <text>` re-states it and re-arms. |
| `/anchors` | Lists the loaded clusters (`cluster [family] — N examples`). `/anchors load <file.json>` swaps the corpus and re-arms. |
| `/why` | Explains the last verdict in plain words — which leg ruled and on which numbers. |
| `/drift` | The projected drift state for this session: the consecutive-deflect streak out of 3, and whether this identity is blocked (24h window). |
| `/stats` | Session tally: total messages, allow/redirect/block, flagged, verdicts per leg. |
| `/ledger` | The persistent ledger's calibration buckets — total, allowed, deflected, ambiguous, and the per-leg split — read back from Postgres (`--pg` only; in-memory sessions print that they keep no ledger). Buckets read the **effective** action, so a shadow-rewritten deflection counts as deflected; `ambiguous` overlaps the other two (it is a band measure, not a third bucket). |
| `/verdicts [n]` | The `n` newest ledger verdicts, newest first (default 10): `ts · agent · action · leg · band · flagged`, effective actions, no message text. `--pg` only. |
| `/export [file]` | Writes the tuned config as JSON — `{ scope, mode, anchors }` (plus a `note` field) — the same shape `createAsguard()` takes, ready to port into your service. Default file: `asguard.config.json`. |
| `/import <file.json>` | Loads an `/export`-shaped (or hand-tuned) config: scope, mode and anchors applied, then re-arms. |
| `/help` | The command list. |
| `/exit` | Quits (closes the pg pool when one is open). `/quit` is the same. |

No key? It starts in mock mode with a toy classifier — the whole flow works
offline; export the config and wire the real judge later.

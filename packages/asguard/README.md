# @triptip-org/asguard

> asguard's simple front door — one call to arm the whole cascade.

```typescript
import { createAsguard } from "@triptip-org/asguard";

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

## Playground

Experiment without writing code — interactive REPL, verdict boxes, mode
flipping, scope re-stating. Needs `GEMINI_API_KEY` for the real judge, or
`--mock` for a toy classifier with no key and no network:

```bash
npx asguard-playground          # live judge
npx asguard-playground --mock   # toy classifier, instant
```

State persists in Postgres with `--pg <url>` (or `ASGUARD_PG_URL`): anchors,
verdicts, drift and `/mode` flips go through
`@triptip-org/asguard-storage-pg` instead of memory, and the startup banner
tells you which storage you got — the arm-time configuration box carries a
`storage` row naming the host, port, database and schema (never credentials):

```bash
npx asguard-playground --pg postgres://user:pass@localhost:5432/mydb
# local server without TLS? append ?sslmode=disable to the URL:
npx asguard-playground --pg "postgres://user:pass@localhost:5432/mydb?sslmode=disable"
```

A database that is down never blocks the REPL — one warning line, then
in-memory, with the banner saying so; `--mock` still wins over `--pg` (the toy
classifier keeps no state).

If embeds time out on your machine (core's default budget is 300ms), the
playground already runs with a 2s budget — override with
`ASGUARD_TIMEOUT_EMBED_MS`.

The demo assistant (scope-prompted Gemini) **answers in-scope messages** so you
can assess replies, not just verdicts — and in enforce mode, deflected messages
get the scripted deflection instead. If embeds time out on your machine (core's
default budget is 300ms), the playground already runs with a 2s budget — override
with `ASGUARD_TIMEOUT_EMBED_MS`.

Commands: `/mode`, `/scope`, `/anchors load <file.json>`, `/why` (plain-language
verdict explanation), `/drift`, `/stats`, **`/export`** (writes your tuned
scope + mode + anchors as JSON — the same shape `createAsguard` takes, ready to
port into your service), `/help`, `/exit`.

No key? It starts in mock mode with a toy classifier — the whole flow works
offline; export the config and wire the real judge later.

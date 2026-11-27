# @triptip-org/asguard-embeddings-openai

> The OpenAI embedding adapter for asguard — maps the `openai` SDK onto asguard-core's `EmbeddingPort`.

Core defines *what* the cascade needs (a port); this package supplies the *who*. Hand it to
the embed-text leg and `text-embedding-3-small` becomes the encoder behind the L2a fast path:

```typescript
import { createOpenAIEmbedding } from "@triptip-org/asguard-embeddings-openai";
import { createTopicGuard, EmbedTextLeg, DEFAULT_CONFIG, /* …stores, logger, familyOf */ } from "@triptip-org/asguard-core";

const embedding = createOpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY });

const guard = createTopicGuard({
  legs: [
    new EmbedTextLeg({ embedding, anchors, config: DEFAULT_CONFIG, logger, familyOf }),
    // the decisions leg, drift tracker …
  ],
  /* … */
});

// the adapter is a port, so nothing downstream knows OpenAI is behind it
await guard.check({ modality: "text", content: "best time to visit Greece",
                    meta: { identityKey: "u1", sessionId: "s1" }, agent: "travel-agent" });
```

In tests, inject `client` instead of `apiKey` — a fake with the same one-method shape
(`embeddings.create`) replaces the SDK entirely, and the injected client wins whenever
both are set.

## Pinning and `modelVersion`

The adapter never floats a model name through the port. It resolves the options once —
`model` `"text-embedding-3-small"`, `dimensions` `1536` — sends both on every
`embeddings.create` call, and reports what it used as `` `${model}@${dims}` ``:
`"text-embedding-3-small@1536"`. That string is the encoder's identity, so anchor rows and
cached verdicts record exactly which encoder produced their vectors. Override `dimensions`
(or `model`) and the identity changes with it (`"text-embedding-3-small@1024"`) —
deliberately, since a different dimensionality produces vectors a stored corpus cannot be
compared against. OpenAI has no task-type knob, so this identity is shorter than the Gemini
adapter's — the dimensions term is what makes a configuration change read as a new encoder.
Pin one configuration per corpus and keep it; when you must change it, re-embed the corpus
rather than mixing identities.

## Surface

- `createOpenAIEmbedding(opts)` — the `EmbeddingPort` plus `embedMany(contents)`, a native
  batch (one `embeddings.create` call, order-preserving) for corpus seeding.
- `OpenAIEmbeddingOptions` — `apiKey`, `client`, `model`, `dimensions`.
- `OpenAIEmbeddingClient` — the minimal structural slice fakes implement.
- `AsguardAdapterError` — the only error the adapter throws, with code `EMPTY_CONTENT`
  (empty/whitespace content), `UNSUPPORTED_MODALITY` (anything but `"text"`), `ZERO_VECTOR`
  (a zero-norm embedding — never a NaN vector), `MISSING_EMBEDDING` (missing/short `data`
  reply), or `MISSING_CREDENTIALS` — thrown at construction when neither `client` nor
  `apiKey` is set, because a missing key is a configuration error, not a runtime outage: it
  fails loud at boot rather than surfacing later as a port failure the cascade would fail
  open on. No retries, no swallowing.

OpenAI does **not** unit-normalize its embeddings upstream — `text-embedding-3-*` vectors
come back with arbitrary magnitude, so their raw cosine/dot values are not comparable across
batches. This adapter L2-normalizes every vector into a `Float32Array` before returning it,
which also makes OpenAI and Gemini vectors interchangeable behind the same port.

Node ≥ 22.

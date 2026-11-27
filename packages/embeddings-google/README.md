# @triptip-org/asguard-embeddings-google

> The Gemini embedding adapter for asguard — maps `@google/genai` onto asguard-core's `EmbeddingPort`.

Core defines *what* the cascade needs (a port); this package supplies the *who*. Hand it to
the embed-text leg and `gemini-embedding-001` becomes the encoder behind the L2a fast path:

```typescript
import { createGeminiEmbedding } from "@triptip-org/asguard-embeddings-google";
import { createTopicGuard, EmbedTextLeg, DEFAULT_CONFIG, /* …stores, logger, familyOf */ } from "@triptip-org/asguard-core";

const embedding = createGeminiEmbedding({ apiKey: process.env.GEMINI_API_KEY });

const guard = createTopicGuard({
  legs: [
    new EmbedTextLeg({ embedding, anchors, config: DEFAULT_CONFIG, logger, familyOf }),
    // the decisions leg, drift tracker …
  ],
  /* … */
});

// the adapter is a port, so nothing downstream knows Gemini is behind it
await guard.check({ modality: "text", content: "best time to visit Greece",
                    meta: { identityKey: "u1", sessionId: "s1" }, agent: "travel-agent" });
```

In tests, inject `client` instead of `apiKey` — a fake with the same one-method shape
(`models.embedContent`) replaces the SDK entirely, and the injected client wins whenever
both are set.

## Pinning and `modelVersion`

The adapter never floats a model name through the port. It resolves the options once —
`model` `"gemini-embedding-001"`, `outputDimensionality` `768`, `taskType` `"CLASSIFICATION"`
— sends all three on every `embedContent` call, and reports what it used as
`` `${model}@${dims}/${taskType}` ``: `"gemini-embedding-001@768/CLASSIFICATION"`. That string
is the encoder's identity, so anchor rows and cached verdicts record exactly which encoder
produced their vectors. Override `outputDimensionality` (or `model`/`taskType`) and the
identity changes with it (`"gemini-embedding-001@1536/CLASSIFICATION"`) — deliberately, since
a different dimensionality produces vectors a stored corpus cannot be compared against. Pin
one configuration per corpus and keep it; when you must change it, re-embed the corpus rather
than mixing identities.

## Surface

- `createGeminiEmbedding(opts)` — the `EmbeddingPort` plus `embedMany(contents)`, a native
  batch (one `embedContent` call, order-preserving) for corpus seeding.
- `GeminiEmbeddingOptions` — `apiKey`, `client`, `model`, `outputDimensionality`, `taskType`.
- `GeminiEmbeddingClient` — the minimal structural slice fakes implement.
- `AsguardAdapterError` — the only error the adapter throws, with code `EMPTY_CONTENT`
  (empty/whitespace content), `UNSUPPORTED_MODALITY` (anything but `"text"`), `ZERO_VECTOR`
  (a zero-norm embedding — never a NaN vector), `MISSING_EMBEDDING` (missing/empty
  embeddings reply), or `MISSING_CREDENTIALS` — thrown at construction when neither
  `client` nor `apiKey` is set, because a missing key is a configuration error, not a
  runtime outage: it fails loud at boot rather than surfacing later as a port failure the
  cascade would fail open on. No retries, no swallowing.

Every returned vector is L2-normalized into a `Float32Array`.

Node ≥ 22.

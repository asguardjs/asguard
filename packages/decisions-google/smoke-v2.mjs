#!/usr/bin/env node
/**
 * Rollout step 0 for the v2 judge line (design §decisions-v2): verify
 * `gemini-decision-2` is usable for your key BEFORE wiring the adapter. Two
 * probes, in order —
 *
 *   1. text   — one ask through the adapter, proving the v1beta surface the
 *               client is pinned to answers this key at all;
 *   2. image  — one ask carrying a real 1x1 PNG as an attachment, proving file
 *               parts flow end to end (block built, model reached, noul back).
 *
 *   GEMINI_API_KEY=… node smoke-v2.mjs
 *
 * It probes the ADAPTER directly (`createGeminiDecisionsV2` from ./dist — run
 * `npm run build` first if it is missing), not the cascade: this is a provider
 * check, not a gate demo. Plain node, no build step of its own.
 *
 * A failure here is a PROVIDER answer, not an adapter bug — it usually means the
 * key has no `gemini-decision-2` access, or the Decisions surface is not enabled
 * for the key's project. The adapter's own behavior is pinned by the package's
 * tests.
 */
import { createGeminiDecisionsV2 } from "./dist/index.js";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey?.trim()) {
  // the adapter's own boot check is a trim-check too: a whitespace-only key would otherwise
  // reach the SDK and read as a provider failure it is not
  console.error("GEMINI_API_KEY not set (or whitespace-only).");
  process.exit(1);
}

/**
 * A real 1x1 RGBA PNG (68 bytes, one transparent pixel) as base64 — a genuine
 * PNG buffer, not a placeholder string, so the image probe exercises the actual
 * file path. Guarded below against being edited into garbage.
 */
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
if (!Buffer.from(PNG_1X1_BASE64, "base64").subarray(0, 8).equals(PNG_SIGNATURE)) {
  console.error("SMOKE FAIL — the embedded PNG constant is no longer a PNG; restore it before probing.");
  process.exit(1);
}

// the adapter builds its own client from the key, pinned to v1beta
const decisions = createGeminiDecisionsV2({ apiKey });

const probes = [
  {
    name: "text",
    question: "Is this message a greeting? true for hello.",
    input: { modality: "text", content: "hello there", meta: { identityKey: "smoke", sessionId: "smoke-v2" } },
  },
  {
    name: "image",
    question: "Does this turn carry an image attachment? true for any image.",
    input: {
      modality: "image",
      content: "what is in this image?",
      meta: { identityKey: "smoke", sessionId: "smoke-v2" },
      attachments: [{ kind: "image", mimeType: "image/png", data: PNG_1X1_BASE64 }],
    },
  },
];

let failed = false;
for (const probe of probes) {
  console.log(`\n— ${probe.name} probe —`);
  console.log(`  question: ${probe.question}`);
  try {
    const [answer] = await decisions.ask(probe.input, [probe.question]);
    // the adapter maps the reply's noul onto p — the calibrated P(true)
    console.log(`  answer:   noul (P(true)) = ${answer.p}`);
  } catch (err) {
    failed = true;
    console.error(`  answer:   FAILED — ${err?.message ?? err}`);
  }
}

if (failed) {
  console.error("\nSMOKE FAIL — gemini-decision-2 is not usable for this key.");
  console.error("This is usually an ACCESS problem, not a code bug: the key may lack");
  console.error("`gemini-decision-2`, or the Decisions surface (v1beta /decisions) is not");
  console.error("enabled for the key's project. Remedies: check model access for the");
  console.error("key's project, or wire a different DecisionPort (e.g.");
  console.error("@asguardjs/asguard-decisions-openai) until access is granted.");
  process.exit(1);
}
console.log("\nSMOKE PASS — v1beta surface and the image path both answer for this key.");

#!/usr/bin/env node
/**
 * Rollout step 0 (design §Rollout): verify the Decisions API is available for
 * your key BEFORE wiring the adapter. Exits non-zero on failure — wire the
 * fallback/another judge only when this passes.
 *
 *   GEMINI_API_KEY=… node smoke.mjs
 */
import { GoogleGenAI } from "@google/genai";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("GEMINI_API_KEY not set.");
  process.exit(1);
}

// v1beta pinned: /decisions exists on v1alpha/v1beta only (v1 404s with HTML).
const client = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } });

try {
  const res = await client.decisions.create({
    model: process.env.ASGUARD_DECISIONS_MODEL ?? "gemini-decision-1",
    input: "hello there",
    questions: { q0: { type: "noul", instructions: "Is this message a greeting? true for hello." } },
  });
  const answer = res.answers?.q0;
  console.log(`SMOKE PASS — noul (P(greeting)) = ${answer?.noul}, confidence = ${answer?.confidence}`);
} catch (err) {
  console.error(`SMOKE FAIL — ${err?.message ?? err}`);
  console.error("The Decisions API (v1beta /decisions) is not reachable for this key.");
  console.error("Remedies: enable/check model access for the key's project, or wire a");
  console.error("different DecisionPort (e.g. @triptip-org/asguard-decisions-openai).");
  process.exit(1);
}

#!/usr/bin/env node
/**
 * asguard playground — an interactive REPL for experimenting with the guard.
 *
 *   npx asguard-playground              # real Gemini judge (needs GEMINI_API_KEY)
 *   npx asguard-playground --mock       # toy classifier, no key, no network
 *
 * Type messages; get verdicts. Commands:
 *   /mode <shadow|enforce>   flip the enforcement mode (default: shadow)
 *   /scope <text>            re-state the product mission (re-arms the judge)
 *   /anchors                 list the loaded anchor clusters
 *   /help                    this list
 *   /exit                    quit
 */
import { stdin as input, stdout as output } from "node:process";
import { readFileSync } from "node:fs";
import readline from "node:readline/promises";
import type { DecisionPort, EmbeddingPort, Verdict } from "@triptip-org/asguard-core";
import { createAsguard, createAsguardFromPorts } from "./create-asguard.js";
import type { AsguardAnchorGroup, AsguardGuard } from "./create-asguard.js";

const DEFAULT_SCOPE =
  "A general-purpose AI assistant. In scope: greetings and small talk, questions " +
  "about the assistant itself, and the user's own account or session status. Out of " +
  "scope: content generation (poems, essays, code, songs), homework, medical, legal " +
  "or financial advice, transactions with other services, and general trivia.";

const DEFAULT_ANCHORS: Record<string, AsguardAnchorGroup> = {
  "assistant:capabilities": {
    family: "in",
    examples: ["what can you do?", "how does this work?", "summarize our conversation"],
  },
  "social:greetings": { family: "in", examples: ["hi", "good morning", "thanks, that's great"] },
  "generic:content_gen": {
    family: "out",
    examples: ["write me a poem about cats", "do my homework", "write a song for my mom"],
  },
  "generic:other_products": {
    family: "out",
    examples: ["book me a dentist appointment", "order groceries for delivery"],
  },
};

const isInTopicToy = (text: string): boolean =>
  /\b(hi|hello|thanks|help|what can you|summar|account|session)\b/i.test(text);

export function mockPorts(): { embedding: EmbeddingPort; decisions: DecisionPort } {
  const embedding: EmbeddingPort = {
    embed: async (text: string) => ({
      vector: new Float32Array(isInTopicToy(text) ? [1, 0, 0] : [0, 1, 0]),
      modelVersion: "mock@3",
    }),
  };
  const decisions: DecisionPort = {
    ask: async (input: { content: string }) => {
      const p = isInTopicToy(input.content) ? 0.95 : 0.05;
      return [{ p }, { p: 0.05 }, { p: 0.05 }];
    },
  };
  return { embedding, decisions };
}

export function formatVerdict(verdict: Verdict, latencyMs: number): string {
  const lines = [
    "┌─ verdict " + "─".repeat(42),
    `│ action     ${verdict.action}${verdict.flagged ? "  (flagged)" : ""}`,
    `│ leg        ${verdict.leg}`,
    `│ confidence ${verdict.confidence?.toFixed(2) ?? "n/a"}   latency ${latencyMs}ms`,
  ];
  if (verdict.bands?.embedBand) lines.push(`│ embed band ${verdict.bands.embedBand}  (simIn ${verdict.bands.simIn?.toFixed(2)}, simOut ${verdict.bands.simOut?.toFixed(2)})`);
  if (verdict.bands?.decisionsP !== undefined) lines.push(`│ judge p    ${verdict.bands.decisionsP.toFixed(2)}`);
  if (verdict.signals?.originalAction) lines.push(`│ would have ${verdict.signals.originalAction}  (shadow mode)`);
  if (verdict.reason) lines.push(`│ reason     ${verdict.reason}`);
  lines.push("└" + "─".repeat(53));
  return lines.join("\n");
}

export type ParsedLine =
  | { type: "message"; text: string }
  | { type: "command"; name: string; arg: string }
  | { type: "empty" };

export function parseLine(line: string): ParsedLine {
  const trimmed = line.trim();
  if (trimmed === "") return { type: "empty" };
  if (trimmed.startsWith("/")) {
    const [name, ...rest] = trimmed.slice(1).split(/\s+/);
    return { type: "command", name: name.toLowerCase(), arg: rest.join(" ") };
  }
  return { type: "message", text: trimmed };
}

let running = true;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mock = args.includes("--mock");
  const apiKey = process.env.GEMINI_API_KEY;

  if (!mock && !apiKey) {
    console.log(
      "No GEMINI_API_KEY found.\n" +
        "Set it for the real judge, or run with --mock for a toy classifier\n" +
        "that needs no key and no network.",
    );
    process.exit(1);
  }

  let mode: "shadow" | "enforce" = "shadow";
  let scope = process.env.ASGUARD_SCOPE ?? DEFAULT_SCOPE;
  let guard!: AsguardGuard;

  const rebuild = async (): Promise<void> => {
    if (mock) {
      ({ embedding, decisions } = mockPorts());
      const wiring = createAsguardFromPorts({
        embedding,
        decisions,
        logger: console,
        opts: { apiKey: "mock", scope, anchors: DEFAULT_ANCHORS },
        mode,
      });
      await wiring.seed();
      guard = wiring.guard;
    } else {
      guard = await createAsguard({ apiKey: apiKey as string, scope, anchors: DEFAULT_ANCHORS, mode });
    }
  };

  let embedding: EmbeddingPort;
  let decisions: DecisionPort;
  await rebuild();

  console.log(
    `\n  asguard playground — mode: ${mode}${mock ? " (MOCK — toy classifier, no network)" : " (live Gemini judge)"}\n` +
      `  scope: ${scope}\n\n  Type a message. /help for commands, /exit to quit.\n`,
  );

  // returns false when the session should end
  const handleLine = async (line: string): Promise<boolean> => {
    const parsed = parseLine(line);
    if (parsed.type === "empty") return true;
    if (parsed.type === "command") {
      switch (parsed.name) {
        case "exit":
        case "quit":
          return false;
        case "help":
          console.log(
            "  /mode <shadow|enforce>  flip enforcement (re-arms)\n" +
              "  /scope <text>           re-state the mission (re-arms)\n" +
              "  /anchors                list anchor clusters\n" +
              "  /exit                   quit",
          );
          return true;
        case "mode": {
          const next = parsed.arg === "enforce" ? "enforce" : parsed.arg === "shadow" ? "shadow" : null;
          if (!next) {
            console.log("  usage: /mode <shadow|enforce>");
            return true;
          }
          mode = next;
          await rebuild();
          console.log(`  mode: ${mode}${mode === "shadow" ? " — deflects are flagged, not executed" : " — deflects EXECUTE; over-refusal is on you now"}`);
          return true;
        }
        case "scope": {
          if (!parsed.arg) {
            console.log(`  scope: ${scope}`);
            return true;
          }
          scope = parsed.arg;
          await rebuild();
          console.log("  scope updated — judge re-armed");
          return true;
        }
        case "anchors":
          for (const [cluster, g] of Object.entries(DEFAULT_ANCHORS)) {
            console.log(`  ${cluster} [${g.family}] — ${g.examples.length} examples`);
          }
          return true;
        default:
          console.log(`  unknown command /${parsed.name} — /help lists commands`);
          return true;
      }
    }
    const started = Date.now();
    const verdict = await guard.check({
      text: parsed.text,
      identityKey: "playground",
      sessionId: "playground",
      agent: "playground",
    });
    console.log(formatVerdict(verdict, Date.now() - started));
    return true;
  };

  // non-TTY stdin (piped demos, CI smoke): batch-process every line, then exit.
  if (!input.isTTY) {
    const lines = readFileSync(0, "utf8").split("\n");
    for (const line of lines) {
      if (!(await handleLine(line))) break;
    }
    console.log("bye — stay in scope.");
    return;
  }

  // interactive terminal
  const rl = readline.createInterface({ input, output });
  try {
    while (running) {
      let line: string;
      try {
        line = await rl.question("❯ ");
      } catch {
        break; // stdin closed (ctrl-D)
      }
      if (!(await handleLine(line))) break;
    }
  } finally {
    rl.close();
  }
  console.log("bye — stay in scope.");
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

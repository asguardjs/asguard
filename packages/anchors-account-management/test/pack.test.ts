import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  composeAnchors,
  type AsguardAnchorPack, type ComposeResult, type PackCluster,
} from "@triptip-org/asguard-core";
import { anchorPack } from "../src/index";

/**
 * The account-management pack composes green through core's real validator — a green
 * compose IS the quality gate, since `composeAnchors` throws when a cluster misses the
 * declared bar. This is a small format-proving pack: four clusters at the 5-utterance
 * bar, deliberately IN-ONLY (it leans on a generic pack or consumer-local out anchors for
 * redirection), so the composer's single no-out warning is expected here and pinned
 * (exactly one, and about `out` — any other warning is a regression). The pack id is
 * `account_management` — the underscore form core's id validator requires — while the
 * npm package name keeps its hyphen, and that split is pinned here so it cannot drift.
 * Content invariants are pinned too, because a pack is data.
 */

const clustersOf = (pack: AsguardAnchorPack): PackCluster[] => [
  ...(pack.families.in ?? []),
  ...(pack.families.benign ?? []),
  ...(pack.families.out ?? []),
];

/** Loose verbatim key — catches the "same words, different punctuation" repeat. */
const norm = (utterance: string) =>
  utterance.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

describe("@triptip-org/asguard-anchors-account-management", () => {
  const pack = anchorPack;
  const clusters = clustersOf(pack);
  const bar = pack.quality?.minUtterancesPerCluster ?? 1;
  const composed: ComposeResult = composeAnchors([pack]);
  const utteranceCount = clusters.reduce((n, cluster) => n + cluster.utterances.length, 0);

  it("composes green through core's composer (the quality gate)", () => {
    expect(() => composeAnchors([pack])).not.toThrow();
    expect(composed.anchors.length).toBeGreaterThan(0);
  });

  it("clears its declared bar in every cluster", () => {
    expect(bar).toBe(5);
    for (const cluster of clusters) {
      expect(cluster.utterances.length, `cluster ${cluster.name}`).toBeGreaterThanOrEqual(bar);
    }
  });

  it("uses the underscore pack id the validator requires — the package name keeps the hyphen", () => {
    expect(pack.id).toBe("account_management");
    expect(pack.id).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it("mints exactly one provenance-stamped row per utterance", () => {
    expect(composed.anchors).toHaveLength(utteranceCount);
    // clusters × bar is the floor the composer enforces; this pack sits above it
    expect(composed.anchors.length).toBeGreaterThanOrEqual(clusters.length * bar);
    for (const anchor of composed.anchors) {
      expect(anchor.packId).toBe(pack.id);
      expect(anchor.packVersion).toBe(pack.version);
      expect(anchor.cluster).toMatch(/^account_management:[a-z][a-z0-9_]*$/);
      expect(anchor.id).toBe(`${anchor.cluster}:${anchor.utterance}`);
    }
  });

  it("never repeats an utterance or a cluster name within the pack", () => {
    const seenUtterances = new Set<string>();
    const seenClusters = new Set<string>();
    for (const cluster of clusters) {
      expect(seenClusters.has(cluster.name), `duplicate cluster ${cluster.name}`).toBe(false);
      seenClusters.add(cluster.name);
      for (const utterance of cluster.utterances) {
        expect(seenUtterances.has(norm(utterance)), `duplicate utterance "${utterance}"`).toBe(false);
        seenUtterances.add(norm(utterance));
      }
    }
  });

  it("lands every row in the in family, cluster by cluster", () => {
    for (const cluster of clusters) {
      const rows = composed.anchors.filter((a) => a.cluster === `account_management:${cluster.name}`);
      expect(rows.length, `cluster ${cluster.name}`).toBeGreaterThanOrEqual(bar);
      expect(rows.every((a) => a.family === "in"), `cluster ${cluster.name} is in`).toBe(true);
    }
    expect(composed.anchors.every((anchor) => anchor.family === "in")).toBe(true);
  });

  it("warns once and only about the missing out family — the judge-only posture it chose", () => {
    expect(composed.anchors.some((anchor) => anchor.family === "out")).toBe(false);
    expect(composed.warnings).toHaveLength(1);
    expect(composed.warnings[0]).toContain("out");
  });

  it("stamps the composed corpus version with the pack", () => {
    expect(composed.corpusVersion).toBe(`account_management@${pack.version}`);
  });

  it("keeps the pack version in step with the package version", () => {
    // the version drives corpus_version and the per-pack re-seed sweep, so a package bump
    // that skips the pack's own version would silently seed nothing new. Path is
    // cwd-relative — vitest runs from the package dir (same assumption as bench's config
    // tests) — and the name check turns a wrong-cwd run into a loud miss, not a false pass.
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
      name: string; version: string;
    };
    expect(pkg.name).toBe("@triptip-org/asguard-anchors-account-management");
    expect(pack.version).toBe(pkg.version);
  });
});

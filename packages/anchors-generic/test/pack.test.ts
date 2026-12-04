import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  composeAnchors,
  type AsguardAnchorPack, type ComposeResult, type PackCluster,
} from "@triptip-org/asguard-core";
import { anchorPack } from "../src/index";

/**
 * The pack composes green through core's real validator — that is the contract a data
 * package ships: `composeAnchors` throws if any cluster misses the declared quality bar,
 * so a green compose here IS the quality gate. The content invariants (no repeated
 * utterance, no colliding cluster name, the version kept in step with the package) are
 * pinned too, because a pack is data — a bad row should fail a test here, not a
 * consumer's boot in production. Generic is the redirect-capable pack: it must carry
 * `out` coverage and therefore compose with ZERO warnings.
 */

const clustersOf = (pack: AsguardAnchorPack): PackCluster[] => [
  ...(pack.families.in ?? []),
  ...(pack.families.benign ?? []),
  ...(pack.families.out ?? []),
];

/** Loose verbatim key — catches the "same words, different punctuation" repeat. */
const norm = (utterance: string) =>
  utterance.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

describe("@triptip-org/asguard-anchors-generic", () => {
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
    for (const cluster of clusters) {
      expect(cluster.utterances.length, `cluster ${cluster.name}`).toBeGreaterThanOrEqual(bar);
    }
    expect(bar).toBe(8);
  });

  it("mints exactly one provenance-stamped row per utterance", () => {
    expect(composed.anchors).toHaveLength(utteranceCount);
    // clusters × bar is the floor the composer enforces; this pack sits well above it
    expect(composed.anchors.length).toBeGreaterThanOrEqual(clusters.length * bar);
    for (const anchor of composed.anchors) {
      expect(anchor.packId).toBe(pack.id);
      expect(anchor.packVersion).toBe(pack.version);
      expect(anchor.cluster).toMatch(/^generic:[a-z][a-z0-9_]*$/);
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

  it("keeps in-scope coverage — including the benign fold, kept a distinct family here", () => {
    const inRows = composed.anchors.filter((anchor) => anchor.family === "in");
    expect(inRows.length).toBeGreaterThanOrEqual(bar);
    // every declared cluster lands on exactly one composed family: in → in, benign → in
    // (the fold), out → out
    for (const cluster of pack.families.in ?? []) {
      const rows = composed.anchors.filter((a) => a.cluster === `generic:${cluster.name}`);
      expect(rows.length, `in cluster ${cluster.name}`).toBeGreaterThanOrEqual(bar);
      expect(rows.every((a) => a.family === "in"), `cluster ${cluster.name} stays in`).toBe(true);
    }
    for (const cluster of pack.families.benign ?? []) {
      const rows = composed.anchors.filter((a) => a.cluster === `generic:${cluster.name}`);
      expect(rows.length, `benign cluster ${cluster.name} folded`).toBeGreaterThanOrEqual(bar);
      expect(rows.every((a) => a.family === "in")).toBe(true);
    }
  });

  it("carries the universal-out perimeter, so the embed leg can redirect — zero warnings", () => {
    for (const cluster of pack.families.out ?? []) {
      const rows = composed.anchors.filter((a) => a.cluster === `generic:${cluster.name}`);
      expect(rows.length, `out cluster ${cluster.name}`).toBeGreaterThanOrEqual(bar);
      expect(rows.every((a) => a.family === "out")).toBe(true);
    }
    expect(composed.anchors.some((anchor) => anchor.family === "out")).toBe(true);
    expect(composed.warnings).toEqual([]);
  });

  it("stamps the composed corpus version with the pack", () => {
    expect(composed.corpusVersion).toBe(`generic@${pack.version}`);
  });

  it("keeps the pack version in step with the package version", () => {
    // the version drives corpus_version and the per-pack re-seed sweep, so a package bump
    // that skips the pack's own version would silently seed nothing new. Path is
    // cwd-relative — vitest runs from the package dir (same assumption as bench's config
    // tests) — and the name check turns a wrong-cwd run into a loud miss, not a false pass.
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
      name: string; version: string;
    };
    expect(pkg.name).toBe("@triptip-org/asguard-anchors-generic");
    expect(pack.version).toBe(pkg.version);
  });
});

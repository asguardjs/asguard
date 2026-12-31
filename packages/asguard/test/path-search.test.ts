import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  FILE_KINDS,
  SKIP_DIRS,
  commonPrefix,
  fileKindOf,
  findMentions,
  mentionContext,
  rankFiles,
  resolveMentions,
  filesForMentions,
  searchRoot,
  stripMentions,
  walkFiles,
  type SearchFile,
} from "../src/path-search.js";

/** A file entry that never touched a disk — ranking and mentions are pure, so is their fixture. */
const f = (path: string): SearchFile => ({ path, relative: `./${path}`, isDir: false });
const d = (path: string): SearchFile => ({ path, relative: `./${path}`, isDir: true });

// ─── the extension map /file and @mentions share ───

describe("FILE_KINDS — the one map", () => {
  it("covers every kind core's Attachment names, and SUPPORTED_FILES is derived from it", () => {
    const kinds = [...new Set(Object.values(FILE_KINDS).map((entry) => entry.kind))].sort();
    expect(kinds).toEqual(["audio", "image", "pdf", "video"]);
    expect(Object.keys(FILE_KINDS).join(" ")).toContain("jpg");
    expect(fileKindOf("vacation.jpg")).toEqual({ kind: "image", mimeType: "image/jpeg" });
  });

  it("SKIP_DIRS names the directories a walk never descends into", () => {
    expect(SKIP_DIRS).toContain("node_modules");
    expect(SKIP_DIRS).toContain(".git");
  });
});

// ─── walkFiles — the one export that touches the fs ───

describe("walkFiles", () => {
  const root = mkdtempSync(join(tmpdir(), "asguard-walk-"));

  afterAll(() => {
    // the unreadable-directory test restores its own perms; this is the safety net that
    // keeps a failed assertion from leaving an unremovable tmp dir behind
    try {
      chmodSync(join(root, "locked"), 0o755);
    } catch {
      /* already gone */
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("walks depth-first, each directory sorted before its children, code-unit order", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-walk-"));
    mkdirSync(join(dir, "zeta"), { recursive: true });
    writeFileSync(join(dir, "zeta", "b.txt"), "b");
    writeFileSync(join(dir, "zeta", "a.txt"), "a");
    writeFileSync(join(dir, "Alpha.txt"), "A");
    writeFileSync(join(dir, "apple.txt"), "a");
    expect(walkFiles(dir).map((file) => file.path)).toEqual([
      "Alpha.txt",
      "apple.txt",
      "zeta",
      "zeta/a.txt",
      "zeta/b.txt",
    ]);
    rmSync(dir, { recursive: true });
  });

  it("reports './'-prefixed display paths and which entries are directories", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-walk-"));
    mkdirSync(join(dir, "hotels"));
    writeFileSync(join(dir, "hotels", "inn.jpg"), "");
    expect(walkFiles(dir)).toEqual([
      { path: "hotels", relative: "./hotels", isDir: true },
      { path: "hotels/inn.jpg", relative: "./hotels/inn.jpg", isDir: false },
    ]);
    rmSync(dir, { recursive: true });
  });

  it("never descends into SKIP_DIRS and never lists hidden entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-walk-"));
    mkdirSync(join(dir, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "left-pad", "index.js"), "");
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), "ref:");
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "bundle.js"), "");
    writeFileSync(join(dir, ".env"), "SECRET=");
    writeFileSync(join(dir, "keep.txt"), "");
    expect(walkFiles(dir).map((file) => file.path)).toEqual(["keep.txt"]);
    rmSync(dir, { recursive: true });
  });

  it("skips an unreadable directory silently — one chmod 000 must not take the picker down", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-walk-"));
    mkdirSync(join(dir, "locked"), { recursive: true });
    writeFileSync(join(dir, "locked", "secret.txt"), "");
    writeFileSync(join(dir, "next-to-it.txt"), "");
    if (process.getuid !== undefined && process.getuid() === 0) return; // root reads anything
    chmodSync(dir + "/locked", 0o000);
    try {
      expect(walkFiles(dir).map((file) => file.path)).toEqual(["locked", "next-to-it.txt"]);
    } finally {
      chmodSync(join(dir, "locked"), 0o755);
    }
    rmSync(dir, { recursive: true });
  });

  it("a root that cannot be read is an empty walk, not a throw", () => {
    expect(walkFiles(join(root, "no-such-dir"))).toEqual([]);
  });

  it("a symlink is listed as itself and never followed, so a cycle cannot hang the walk", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-walk-"));
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real", "inside.txt"), "x");
    symlinkSync("real", join(dir, "link"));
    const files = walkFiles(dir);
    expect(files.map((file) => file.path)).toEqual(["link", "real", "real/inside.txt"]);
    expect(files[0].isDir).toBe(false); // Dirent is an lstat answer: the link is not a dir
    rmSync(dir, { recursive: true });
  });

  it("stops at maxFiles entries — the picker ranks a snapshot, not the whole disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "asguard-walk-"));
    mkdirSync(join(dir, "many"));
    for (let i = 0; i < 12; i++) writeFileSync(join(dir, "many", `f${String(i).padStart(2, "0")}.txt`), "");
    const all = walkFiles(dir);
    expect(all).toHaveLength(13); // the directory itself plus its twelve files
    const capped = walkFiles(dir, 5);
    expect(capped).toHaveLength(5);
    expect(capped).toEqual(all.slice(0, 5)); // a prefix of the same deterministic order
    expect(walkFiles(dir, 0)).toEqual([]);
    rmSync(dir, { recursive: true });
  });
});

// ─── rankFiles — a partial query against a walk ───

describe("rankFiles", () => {
  it("an empty query is the picker's opening state: walk order, score 0, nothing highlighted", () => {
    const files = [f("b.txt"), f("a.txt"), d("c")];
    expect(rankFiles("", files)).toEqual([
      { file: files[0], score: 0 },
      { file: files[1], score: 0 },
      { file: files[2], score: 0 },
    ]);
    expect(rankFiles("   ", files, 2)).toEqual([
      { file: files[0], score: 0 },
      { file: files[1], score: 0 },
    ]);
    expect(rankFiles("", files, 0)).toEqual([]);
  });

  it("a basename match outranks a path-only match, however contiguous the path one is", () => {
    const files = [f("worcester/notes.md"), f("hotels/Worcester-Hotel.jpg")];
    const ranked = rankFiles("worcester", files);
    expect(ranked[0].file.path).toBe("hotels/Worcester-Hotel.jpg");
    // 100 basename + round(9/9 · 40) contiguous + 25 at the start of the basename
    expect(ranked[0].score).toBe(165);
    // the basename "notes.md" cannot carry the query; the whole path can — 10 + 40, never above
    expect(ranked[1].file.path).toBe("worcester/notes.md");
    expect(ranked[1].score).toBe(50);
    expect(ranked[1].indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("a contiguous run beats a scattered one", () => {
    const files = [f("Worcester.png"), f("cter.png")];
    const ranked = rankFiles("cter", files);
    expect(ranked.map((r) => r.file.path)).toEqual(["cter.png", "Worcester.png"]);
    // "cter.png" spells it: run 4 → 100 + round(4/4 · 40) + 25 for starting the basename
    expect(ranked[0].score).toBe(165);
    // "Worcester.png" scatters it across c…t-e-r: run 3 of 4 → 100 + round(3/4 · 40), no start bonus
    expect(ranked[1].score).toBe(130);
  });

  it("a match at the start of the basename wins over one buried in it", () => {
    const files = [f("MidWorcester.png"), f("worcester.png")];
    expect(rankFiles("wor", files).map((r) => r.file.path)).toEqual(["worcester.png", "MidWorcester.png"]);
    // both contiguous; the 25-point start bonus is the only difference
    expect(rankFiles("wor", files)[0].score).toBe(165);
    expect(rankFiles("wor", files)[1].score).toBe(140);
  });

  it("matching is case-insensitive, in both directions", () => {
    const files = [f("hotels/Worcester-Hotel.jpg")];
    expect(rankFiles("WOR", files)).toHaveLength(1);
    expect(rankFiles("wor", files)[0].indices).toEqual([7, 8, 9]); // indices into file.path
  });

  it("something that matches nothing is not returned at all", () => {
    expect(rankFiles("zzz", [f("a.txt"), f("b/c.jpg")])).toEqual([]);
  });

  it("respects the limit", () => {
    const files = [f("aa.txt"), f("ab.txt"), f("ac.txt")];
    expect(rankFiles("a", files, 2).map((r) => r.file.path)).toEqual(["aa.txt", "ab.txt"]);
    expect(rankFiles("a", files)).toHaveLength(3);
  });

  it("ties break by shorter path, then lexicographic — and not by the order they arrived in", () => {
    const equal = (path: string): SearchFile => f(path); // same basename → same score
    expect(rankFiles("b", [equal("aa/b.txt"), equal("bb/b.txt")]).map((r) => r.file.path)).toEqual([
      "aa/b.txt",
      "bb/b.txt",
    ]);
    expect(rankFiles("b", [equal("xx/b.txt"), equal("a/b.txt")]).map((r) => r.file.path)).toEqual([
      "a/b.txt",
      "xx/b.txt",
    ]);
    expect(rankFiles("b", [equal("bb/b.txt"), equal("aa/b.txt")]).map((r) => r.file.path)).toEqual([
      "aa/b.txt",
      "bb/b.txt",
    ]);
  });

  it("an emoji in the filename is one character and two code units — it still matches, at the right index", () => {
    const ranked = rankFiles("beach", [f("📷-beach.jpg")]);
    expect(ranked).toHaveLength(1);
    expect(ranked[0].score).toBe(140); // contiguous run 5 of 5 → 100 + 40; the match is not at index 0
    expect(ranked[0].indices).toEqual([3, 4, 5, 6, 7]); // past the two-unit 📷 and the dash
    expect(rankFiles("📷", [f("📷-beach.jpg")])[0].indices).toEqual([0]);
  });

  it("a directory can rank too — Tab completes directories as well as files", () => {
    expect(rankFiles("wor", [d("Worcester"), f("Worcester/Cathedral.png")])[0].file.isDir).toBe(true);
  });
});

// ─── commonPrefix — what Tab can already commit ───

describe("commonPrefix", () => {
  it("the longest shared directory path, no trailing slash", () => {
    expect(commonPrefix([f("a/b/x.txt"), f("a/b/y.txt"), d("a/b/z")])).toBe("a/b");
  });

  it("a shared segment that is really a filename's text is not a prefix", () => {
    expect(commonPrefix([f("a/b.txt"), f("a/b/c.txt")])).toBe("a");
  });

  it("nothing shared is an empty string", () => {
    expect(commonPrefix([f("a/x.txt"), f("b/y.txt")])).toBe("");
  });

  it("fewer than two files has nothing in common to say", () => {
    expect(commonPrefix([])).toBe("");
    expect(commonPrefix([f("a/b/c.txt")])).toBe("");
  });

  it("two entries at the same path share everything they are", () => {
    expect(commonPrefix([f("a/b.txt"), f("a/b.txt")])).toBe("a/b.txt");
  });
});

// ─── findMentions — reading @tokens out of a typed line ───

describe("findMentions", () => {
  it("a mention mid-line is the @ plus its non-whitespace run", () => {
    const line = "is this a hotel? @Worcester";
    expect(findMentions(line)).toEqual([{ raw: "@Worcester", query: "Worcester", start: 17, end: 27 }]);
  });

  it("a bare @ is still a mention with an empty query — the trigger Tab completes", () => {
    expect(findMentions("hi @")).toEqual([{ raw: "@", query: "", start: 3, end: 4 }]);
    expect(findMentions("@ then")).toEqual([{ raw: "@", query: "", start: 0, end: 1 }]);
  });

  it("finds every mention, left to right", () => {
    expect(findMentions("@a then @b")).toEqual([
      { raw: "@a", query: "a", start: 0, end: 2 },
      { raw: "@b", query: "b", start: 8, end: 10 },
    ]);
  });

  it("an @ preceded by a word character is an address, not a mention", () => {
    expect(findMentions("mail me at a@b.com")).toEqual([]);
    expect(findMentions("room 12@34")).toEqual([]);
    // the word set is Unicode: é is a word character too, so `café@x` is an address, not a token
    expect(findMentions("write to café@x")).toEqual([]);
  });

  it("a mention may itself be spelled with accents", () => {
    expect(findMentions("look at @hôtél")).toEqual([
      { raw: "@hôtél", query: "hôtél", start: 8, end: 14 },
    ]);
  });

  it("a query headed by another @ is not a mention — no file is ever called @", () => {
    expect(findMentions("what is @@")).toEqual([]);
    expect(findMentions("@@notes.md")).toEqual([]);
    expect(findMentions("then @@ a blank")).toEqual([]);
  });

  it("trailing sentence punctuation ends the query but stays in the span the completion replaces", () => {
    expect(findMentions("check @Worcester.")).toEqual([
      { raw: "@Worcester.", query: "Worcester", start: 6, end: 17 },
    ]);
    expect(findMentions("(@foo, see)")).toEqual([{ raw: "@foo,", query: "foo", start: 1, end: 6 }]);
  });

  it("the dots inside a path survive — only a trailing run is cut", () => {
    const [mention] = findMentions("look at @src/path-search.ts)");
    expect(mention.query).toBe("src/path-search.ts");
    expect(mention.raw).toBe("@src/path-search.ts)");
    expect(mention.end - mention.start).toBe(mention.raw.length);
  });

  it("a line with no mention at all is an empty list", () => {
    expect(findMentions("plain question, no mention")).toEqual([]);
    expect(findMentions("")).toEqual([]);
  });
});

// ─── resolveMentions — a token becomes a file, or an apology ───

describe("resolveMentions", () => {
  const files: SearchFile[] = [
    f("notes.md"),
    f("hotels/Worcester-Hotel.jpg"),
    f("Worcester/Cathedral.png"),
    f("Worcester/Tower.mp4"),
    d("Worcester"),
  ];

  it("an exact relative path wins outright — the typed path is never second-guessed", () => {
    const { mentions, unresolved } = resolveMentions("look at @Worcester/Cathedral.png", files);
    expect(unresolved).toEqual([]);
    expect(mentions[0].file).toEqual(f("Worcester/Cathedral.png"));
  });

  it("the './' display form resolves too", () => {
    const { mentions, unresolved } = resolveMentions("@./notes.md please", files);
    expect(unresolved).toEqual([]);
    expect(mentions[0].file?.path).toBe("notes.md");
  });

  it("an exact basename resolves, case-insensitively", () => {
    expect(resolveMentions("@notes.md", files).mentions[0].file?.path).toBe("notes.md");
    expect(resolveMentions("@NOTES.MD", files).mentions[0].file?.path).toBe("notes.md");
  });

  it("a directory entry resolves like any other basename", () => {
    const { mentions, unresolved } = resolveMentions("@Worcester", files);
    expect(unresolved).toEqual([]);
    expect(mentions[0].file?.isDir).toBe(true);
  });

  it("a unique basename containing the query resolves — the fuzzy case", () => {
    expect(resolveMentions("@cathedral", files).mentions[0].file?.path).toBe("Worcester/Cathedral.png");
    expect(resolveMentions("@CATHEDRAL", files).unresolved).toEqual([]);
  });

  it("two files that match equally well stay unresolved — ask, do not guess", () => {
    const ambiguous = [...files, f("a/shot.png"), f("b/shot.png")];
    const { mentions, unresolved } = resolveMentions("the @shot.png turn", ambiguous);
    expect(unresolved).toEqual(["shot.png"]);
    expect(mentions[0].file).toBeUndefined();
    const { mentions: fuzzy, unresolved: fuzzyUnresolved } = resolveMentions("@hotel", [
      f("hotels/Worcester-Hotel.jpg"),
      f("Hotel-B.pdf"),
    ]);
    expect(fuzzyUnresolved).toEqual(["hotel"]);
    expect(fuzzy[0].file).toBeUndefined();
  });

  it("something that matches nothing lands in unresolved with its query", () => {
    const { mentions, unresolved } = resolveMentions("is @zzz a hotel?", files);
    expect(unresolved).toEqual(["zzz"]);
    expect(mentions[0].file).toBeUndefined();
  });

  it("the bare @ trigger is not an unresolved query — it has not failed anything yet", () => {
    const { mentions, unresolved } = resolveMentions("attach @", files);
    expect(unresolved).toEqual([]);
    expect(mentions[0].query).toBe("");
    expect(mentions[0].file).toBeUndefined();
  });

  it("resolves and unresolved share one line without confusing each other", () => {
    const { mentions, unresolved } = resolveMentions("compare @cathedral with @zzz", files);
    expect(unresolved).toEqual(["zzz"]);
    expect(mentions[0].file?.path).toBe("Worcester/Cathedral.png");
    expect(mentions[1].file).toBeUndefined();
  });
});

// ─── stripMentions — the caption is the question, the paths ride as attachments ───

describe("stripMentions", () => {
  const files: SearchFile[] = [f("Worcester/Cathedral.png"), f("notes.md")];

  it("removes resolved mentions and keeps unresolved ones", () => {
    const line = "compare @Cathedral.png with @zzz";
    const { mentions } = resolveMentions(line, files);
    expect(stripMentions(line, mentions)).toBe("compare with @zzz");
  });

  it("collapses the double spaces a removal leaves and trims the ends", () => {
    const line = "@notes.md is this a hotel?";
    const { mentions } = resolveMentions(line, files);
    expect(stripMentions(line, mentions)).toBe("is this a hotel?");
  });

  it("takes the token's trailing punctuation with it, so no stray period is left behind", () => {
    const line = "is this a hotel? @Cathedral.png.";
    const { mentions } = resolveMentions(line, files);
    expect(stripMentions(line, mentions)).toBe("is this a hotel?");
  });

  it("a line that is nothing but a resolved mention is an attachments-only turn", () => {
    const { mentions } = resolveMentions("@Cathedral.png", files);
    expect(stripMentions("@Cathedral.png", mentions)).toBe("");
  });

  it("strips by position, not by the order the mentions arrived in", () => {
    const line = "@notes.md then @Cathedral.png";
    const { mentions } = resolveMentions(line, files);
    expect(stripMentions(line, [...mentions].reverse())).toBe("then");
  });

  it("nothing resolved leaves the line as it was typed", () => {
    expect(stripMentions("@zzz hello", [])).toBe("@zzz hello");
    expect(stripMentions("hello", [])).toBe("hello");
  });
});

describe("mentionContext — the caret's @token", () => {
  it("the caret just past a bare @ is live, with an empty query", () => {
    expect(mentionContext("hi @", 4)).toEqual({ start: 3, query: "", end: 4 });
  });

  it("the caret inside a token ranks on the WHOLE token, not the caret-to-@ slice", () => {
    expect(mentionContext("hi @wor", 7)).toEqual({ start: 3, query: "wor", end: 7 });
    // the caret mid-token still reads the whole token, so a pick never leaves a dangling tail
    expect(mentionContext("hi @wor", 5)).toEqual({ start: 3, query: "wor", end: 7 });
  });

  it("the caret past a space is dead — the token ended", () => {
    expect(mentionContext("hi @wor ld", 8)).toBeUndefined();
    expect(mentionContext("hi @wor ", 8)).toBeUndefined();
  });

  it("a @ glued to a word in front is an address, not a context", () => {
    expect(mentionContext("a@", 2)).toBeUndefined();
    expect(mentionContext("café@", 5)).toBeUndefined();
  });

  it("@@ is punctuation, not a context", () => {
    expect(mentionContext("@@", 2)).toBeUndefined();
    expect(mentionContext("@@x", 3)).toBeUndefined();
  });

  it("the caret before the @ is dead — nothing is typed into it yet", () => {
    expect(mentionContext("@", 0)).toBeUndefined();
    expect(mentionContext("hi @", 3)).toBeUndefined();
  });

  it("a token ending in sentence punctuation keeps it out of the QUERY, though the span covers it", () => {
    // `end` is the token's end, so the span a pick replaces takes the stray punctuation too —
    // only the lookup drops it, exactly as `findMentions` does at send time
    expect(mentionContext("see @wor.", 9)).toEqual({ start: 4, query: "wor", end: 9 });
  });

  it("a token may carry a path separator — the user is spelling a directory", () => {
    expect(mentionContext("@src/pa", 7)).toEqual({ start: 0, query: "src/pa", end: 7 });
  });
});

describe("mentionContext and findMentions agree on what a mention means", () => {
  it("trailing sentence punctuation is not part of the lookup, though the span still covers it", () => {
    // the picker strips it for ranking, exactly as `findMentions` strips it for resolving —
    // otherwise `@beach?` shows no candidates live and then attaches anyway on send
    for (const line of ["@beach?", "@beach!", "@beach,"]) {
      expect(mentionContext(line, line.length)).toEqual({
        start: 0,
        query: "beach",
        end: line.length,
      });
    }
  });

  it("the dots INSIDE a path survive — only a trailing run is noise", () => {
    expect(mentionContext("@src/x.ts", 9)).toEqual({ start: 0, query: "src/x.ts", end: 9 });
    expect(mentionContext("@src/x.ts.", 10)).toEqual({ start: 0, query: "src/x.ts", end: 10 });
  });
});

describe("walkFiles with a prefix — naming files that live outside the caller's directory", () => {
  let dir: string;
  let outside: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "walk-root-"));
    outside = mkdtempSync(join(tmpdir(), "walk-outside-"));
    mkdirSync(join(dir, "inner"));
    writeFileSync(join(dir, "inner", "a.txt"), "x");
    writeFileSync(join(dir, "b.txt"), "x");
    writeFileSync(join(outside, "c.txt"), "x");
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("with no prefix, paths are relative to the root and displayed with a ./ — exactly as before", () => {
    expect(walkFiles(dir).map((file) => file.path)).toEqual(["b.txt", "inner", "inner/a.txt"]);
    expect(walkFiles(dir).map((file) => file.relative)).toEqual([
      "./b.txt",
      "./inner",
      "./inner/a.txt",
    ]);
  });

  it("with a prefix, every path carries it and the display shows it verbatim", () => {
    const walked = walkFiles(outside, 5000, "../somewhere/");
    expect(walked.map((file) => file.path)).toEqual(["../somewhere/c.txt"]);
    expect(walked.map((file) => file.relative)).toEqual(["../somewhere/c.txt"]);
  });

  it("an absolute prefix produces a path readFileSync can open with no cwd at all", () => {
    const file = walkFiles(outside, 5000, outside + "/").find((at) => at.path.endsWith("c.txt"));
    expect(file?.path.startsWith("/")).toBe(true);
    expect(readFileSync(file?.path as string, "utf8")).toBe("x");
  });
});

describe("searchRoot — following the path the user typed", () => {
  const cwd = "/repo/packages/app";

  it("a bare query searches the working directory, unchanged", () => {
    expect(searchRoot("beac", cwd)).toEqual({ root: cwd, prefix: "", query: "beac" });
  });

  it("a path INSIDE the working directory stays on the cwd walk — the whole tree is ranked", () => {
    // stripping the directory here would lose the discrimination the ranking needs
    expect(searchRoot("src/pa", cwd)).toEqual({ root: cwd, prefix: "", query: "src/pa" });
  });

  it("../ re-roots the walk on the parent and strips the prefix from the query", () => {
    expect(searchRoot("../pa", cwd)).toEqual({ root: "/repo/packages", prefix: "../", query: "pa" });
    expect(searchRoot("../../pa", cwd)).toEqual({ root: "/repo", prefix: "../../", query: "pa" });
  });

  it("a directory deeper inside the escape keeps its sub-path in the prefix", () => {
    expect(searchRoot("../docs/x", cwd)).toEqual({
      root: "/repo/packages/docs",
      prefix: "../docs/",
      query: "x",
    });
  });

  it("an absolute path re-roots exactly where it says", () => {
    expect(searchRoot("/tmp/sub/pa", cwd)).toEqual({
      root: "/tmp/sub",
      prefix: "/tmp/sub/",
      query: "pa",
    });
    expect(searchRoot("/", cwd)).toEqual({ root: "/", prefix: "/", query: "" });
  });

  it("~/ expands to the home directory, because readFileSync will not", () => {
    expect(searchRoot("~/pa", cwd)).toEqual({
      root: homedir(),
      prefix: homedir() + "/",
      query: "pa",
    });
  });

  it("a lone .. is the parent, and a trailing slash means an empty query", () => {
    expect(searchRoot("..", cwd)).toEqual({ root: "/repo/packages", prefix: "../", query: "" });
    expect(searchRoot("../", cwd)).toEqual({ root: "/repo/packages", prefix: "../", query: "" });
  });
});

describe("filesForMentions — one walk per search root the line needs", () => {
  let dir: string;
  let outside: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "roots-"));
    outside = mkdtempSync(join(tmpdir(), "roots-out-"));
    writeFileSync(join(dir, "inside.txt"), "x");
    writeFileSync(join(outside, "away.txt"), "x");
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("a line whose mentions all sit inside the working directory is one plain walk", () => {
    const files = filesForMentions("see @inside", dir);
    expect(files.map((file) => file.path)).toEqual(["inside.txt"]);
  });

  it("an escaping mention gets its own walk, prefixed so it still resolves", () => {
    const files = filesForMentions(`see @${outside}/awa`, dir);
    expect(files.map((file) => file.path)).toEqual([`${outside}/away.txt`]);
  });

  it("two mentions naming two roots get two walks, concatenated", () => {
    const files = filesForMentions(`@inside and @${outside}/awa`, dir);
    expect(files.map((file) => file.path)).toEqual(["inside.txt", `${outside}/away.txt`]);
  });

  it("resolving against it works end to end — the picker and the send agree", () => {
    const { mentions } = resolveMentions(`@${outside}/away.txt`, filesForMentions(`@${outside}/away.txt`, dir));
    expect(mentions[0]?.file?.path).toBe(`${outside}/away.txt`);
    expect(readFileSync(mentions[0]?.file?.path as string, "utf8")).toBe("x");
  });
});

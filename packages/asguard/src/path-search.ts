/**
 * The pure core behind the playground's `@`-mention file search: walk the working
 * directory once, rank what it found against a partial query, resolve `@tokens`
 * in a typed line, and say what the completion's common prefix is.
 *
 * Everything here is deterministic and unit-tested. Exactly ONE export touches the
 * filesystem (`walkFiles`) — the REPL hands its result to the rest, which never
 * reads a byte, so ranking and mention resolution are testable without a disk and
 * safe to call on every keystroke.
 *
 * Also home of `/file`'s extension → { kind, mimeType } map. It used to be a private
 * const in `playground.ts`; an `@`mention attaches a file through the same contract,
 * so the map moved here and the playground imports it back — there is ONE map, and
 * `@` and `/file` cannot drift apart.
 */
import { readdirSync, type Dirent } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import type { Attachment } from "@asguardjs/asguard-core";

// ─── the extension map /file and @mentions share ───

/** The attachment kinds the playground produces — verbatim from core's `Attachment`. */
export type FileKind = Attachment["kind"];

/**
 * `/file`'s (and an `@`mention's) extension → { kind, mimeType } map — total, on purpose:
 * the map IS the contract, and an extension it does not name is an error, never a guess
 * about the bytes. `kind` routes the cascade, `mimeType` stamps the SDK part; one entry
 * keeps them from drifting.
 */
export const FILE_KINDS: Readonly<Record<string, Readonly<{ kind: FileKind; mimeType: string }>>> = {
  jpg: { kind: "image", mimeType: "image/jpeg" },
  jpeg: { kind: "image", mimeType: "image/jpeg" },
  png: { kind: "image", mimeType: "image/png" },
  gif: { kind: "image", mimeType: "image/gif" },
  webp: { kind: "image", mimeType: "image/webp" },
  heic: { kind: "image", mimeType: "image/heic" },
  pdf: { kind: "pdf", mimeType: "application/pdf" },
  mp3: { kind: "audio", mimeType: "audio/mp3" },
  m4a: { kind: "audio", mimeType: "audio/mp4" },
  wav: { kind: "audio", mimeType: "audio/wav" },
  mp4: { kind: "video", mimeType: "video/mp4" },
  mov: { kind: "video", mimeType: "video/mov" },
  webm: { kind: "video", mimeType: "video/webm" },
};

/** `/file`'s usage-line list — derived from the map, so it can never name an entry it lacks. */
export const SUPPORTED_FILES = Object.keys(FILE_KINDS).join(" ");

/**
 * The kind and mime type a `/file` path carries, by its extension — off the BASENAME (a
 * dotted directory must not decide), case-insensitive, and an unnamed extension throws
 * with the list.
 */
export function fileKindOf(path: string): { kind: FileKind; mimeType: string } {
  const name = path.replace(/.*[/\\]/, "");
  const entry = FILE_KINDS[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
  if (entry === undefined) {
    throw new Error(`can't tell the file type of "${name}" — /file reads: ${SUPPORTED_FILES}`);
  }
  return entry;
}

// ─── walking the working directory ───

/** One entry the walker found, relative to the walk root, always with posix separators. */
export interface SearchFile {
  /**
   * The form that both resolves from the process's working directory AND compares equal to what
   * the user typed: `"README.md"` inside it, `"../docs/x.md"` or `"/tmp/x"` outside it. One
   * representation, so `readFileSync` and the send-time `lookup` cannot disagree.
   */
  path: string;
  /** Display form — `"./" + path` inside the working directory, `path` verbatim outside it. */
  relative: string;
  isDir: boolean;
}

/**
 * Directories the walker never descends into, by NAME (a stray file wearing one of these
 * names is rare enough not to matter, and name-matching keeps the rule one check). `.git`
 * and `.claude` are already covered by the hidden-entry rule; they are listed anyway so
 * the skip list reads as the whole truth and survives the day the hidden rule changes.
 */
export const SKIP_DIRS: readonly string[] = [
  "node_modules",
  ".git",
  "dist",
  "coverage",
  ".superpowers",
  ".claude",
  ".vitest",
];

/**
 * Every file and directory under `root`, depth-first, each directory's entries sorted by
 * name — so a directory sits immediately before its own children and the order is stable
 * across machines (code-unit `<`, never `localeCompare`). Paths are posix, relative to
 * `root`; symlinks are listed as the entries they are (`isDirectory` is an lstat answer,
 * so a symlink to a directory is listed but not followed — a cycle cannot hang the walk).
 * Unreadable directories are skipped silently: a `chmod 000` scratch dir must not take
 * the whole picker down. Hidden entries and `SKIP_DIRS` never appear.
 *
 * Stops at `maxFiles` entries (files and directories together) — the REPL ranks a fixed
 * snapshot, not the whole disk. A walk of a home directory or of `/` hits that cap in around
 * 100–200ms, which the picker pays once per open and never per keystroke.
 *
 * `base` is what every path is prefixed with, and it is how the walk names files that live
 * OUTSIDE the process's working directory: `"../"` for the parent, `"/tmp/"` for somewhere
 * absolute. With no `base` the paths are bare and displayed with a `./`, exactly as they always
 * were — the default case is byte-for-byte unchanged.
 */
export function walkFiles(root: string, maxFiles = 5000, base = ""): SearchFile[] {
  const out: SearchFile[] = [];
  const visit = (dir: string, rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable — the picker pretends the directory was never there
    }
    entries.sort((a, b) => lex(a.name, b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.name.startsWith(".") || SKIP_DIRS.includes(entry.name)) continue;
      const at = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const path = `${base}${at}`;
      out.push({ path, relative: base === "" ? `./${at}` : path, isDir: entry.isDirectory() });
      if (entry.isDirectory()) visit(`${dir}/${entry.name}`, at);
    }
  };
  visit(resolve(root), "");
  return out;
}

// ─── following the path the user typed ───

/** Where a mention query asks to search, and what is left to rank once its directory is off. */
export interface SearchRoot {
  /** The directory to walk. */
  root: string;
  /** Prepended to every path the walk produces — the form the user typed, resolvable as-is. */
  prefix: string;
  /** The query with its directory part removed, when that part left the working directory. */
  query: string;
}

/** A directory part that points outside the working directory. `./` does not escape. */
const escapesCwd = (dir: string): boolean =>
  dir.startsWith("/") || dir.startsWith("~") || dir.startsWith("..");

/**
 * The directory a mention query is asking to search.
 *
 * A bare query (`@beac`) walks the working directory, as it always did. So does a path INSIDE it
 * (`@src/pa`) — and there the whole typed query keeps its directory part, because ranking over
 * the whole tree is what makes `src/pa` find the right `pa` among twenty of them.
 *
 * A path that points OUTSIDE the working directory re-roots the walk: `@../pa` walks the parent,
 * `@/tmp/sub/pa` walks `/tmp/sub`, `@~/pa` walks the home directory. The directory part comes off
 * the query and goes into `prefix`, so every path the walk produces is a form that BOTH resolves
 * from the working directory AND compares equal to what the user typed — which is what lets the
 * send-time `lookup` and `readFileSync` agree with the picker without either knowing a root.
 *
 * `~` is expanded to the home directory rather than kept as typed, because `readFileSync` will
 * not expand it.
 */
export function searchRoot(query: string, cwd: string = process.cwd()): SearchRoot {
  const slash = query.lastIndexOf("/");
  let dir = slash === -1 ? "" : query.slice(0, slash + 1);
  let needle = slash === -1 ? query : query.slice(slash + 1);
  // a trailing `..`, `.` or `~` is a directory the user is climbing into, not a file to find
  if (needle === ".." || needle === "." || needle === "~") {
    dir += needle;
    needle = "";
  }
  if (!escapesCwd(dir)) return { root: cwd, prefix: "", query };
  // `~` is a shell convention, not a path: expand it, because `readFileSync` will not
  const base = dir.startsWith("~")
    ? join(homedir(), dir.slice(1)).replace(/\/+$/, "")
    : resolve(cwd, dir);
  const prefix = dir.startsWith("~") ? `${base}/` : dir.endsWith("/") ? dir : `${dir}/`;
  return { root: base, prefix, query: needle };
}

/**
 * Every file the line's mentions could resolve against: one walk per distinct search root they
 * name, concatenated. A line whose mentions all sit inside the working directory is ONE walk —
 * the same one it always was, at the same cost. An escaping mention adds a walk of its own.
 *
 * This is the send-time twin of the picker's live walk, and it exists so the two cannot disagree:
 * both go through `searchRoot`, so both produce the same prefixed `path` for the same typed
 * query, which is what lets `lookup` match and `readFileSync` open without either knowing a root.
 */
export function filesForMentions(
  line: string,
  cwd: string = process.cwd(),
  maxFiles = 5000,
): SearchFile[] {
  const walked = new Map<string, string>(); // root → prefix, first one wins
  for (const mention of findMentions(line)) {
    if (mention.query === "") continue;
    const target = searchRoot(mention.query, cwd);
    if (!walked.has(target.root)) walked.set(target.root, target.prefix);
  }
  return [...walked].flatMap(([root, prefix]) => walkFiles(root, maxFiles, prefix));
}

// ─── ranking a partial query ───

export interface RankResult {
  file: SearchFile;
  score: number;
  /** Where the query matched, as indices into `file.path` (highlight-ready). */
  indices?: number[];
}

/** A basename match outranks any path-only match, always: 100 > 10 + the 40-point contiguity cap. */
const BASENAME_SCORE = 100;
const PATH_SCORE = 10;
/** Contiguity bonus is a share of the needle, capped at CONTIGUITY_CAP — with PATH_SCORE at 10, a path-only match tops out at 50 and can never pass a basename one. */
const CONTIGUITY_CAP = 40;
/** A match that starts at index 0 of the basename is the file the user is spelling. */
const START_BONUS = 25;

/** The last path segment — the part a `@query` is most likely naming. */
const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * The earliest left-to-right case-folded subsequence match of `needle` in `haystack`, as
 * indices into `haystack` ITSELF, or null when the needle cannot be carried. Greedy-earliest
 * keeps the match stable and is what the eye expects: the first occurrence of each character
 * wins. Folding happens one code point at a time rather than on the whole string, because a
 * whole-string fold both drifts every index after a character whose fold changes width
 * (`İ` → `i̇`) and would leave a hotel photo called `📷-beach.jpg` unmatchable.
 */
function subsequence(needle: string, haystack: string): number[] | null {
  const indices: number[] = [];
  let at = 0;
  for (const want of needle.toLowerCase()) {
    const found = foldIndexOf(haystack, want, at);
    if (found === -1) return null;
    indices.push(found);
    at = found + codePointWidth(haystack, found);
  }
  return indices;
}

/** The width, in code units, of the code point at `i` — an emoji is one character, two units. */
function codePointWidth(text: string, i: number): number {
  return (text.codePointAt(i) as number) > 0xffff ? 2 : 1;
}

/** The first index ≥ `from` whose code point folds to `want`, or -1 if none does. */
function foldIndexOf(text: string, want: string, from: number): number {
  for (let i = from; i < text.length; i += codePointWidth(text, i)) {
    if (String.fromCodePoint(text.codePointAt(i) as number).toLowerCase() === want) return i;
  }
  return -1;
}

/** The longest run of consecutive indices — a contiguous hit spells the name, a scattered one only echoes it. */
function longestRun(indices: readonly number[]): number {
  let best = 0;
  let run = 0;
  for (let i = 0; i < indices.length; i++) {
    run = i > 0 && indices[i] === indices[i - 1] + 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return best;
}

/**
 * Code-unit order, three-way — never `localeCompare`, which answers to the machine's locale
 * and would turn every "deterministic order" in this file into a per-machine opinion.
 */
function lex(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

function scoreMatch(inBasename: boolean, indices: readonly number[], needleLength: number): number {
  const contiguity = Math.round((longestRun(indices) / needleLength) * CONTIGUITY_CAP);
  const start = inBasename && indices[0] === 0 ? START_BONUS : 0;
  return (inBasename ? BASENAME_SCORE : PATH_SCORE) + contiguity + start;
}

/**
 * Rank `files` against a partial `query`, best first, at most `limit` of them. The match
 * is a case-insensitive subsequence on the BASENAME when the basename can carry it, and
 * the whole relative path otherwise — `@wor` means `Worcester-Cathedral.png`, not every
 * file under `work/`. Basename matches score above path-only matches by construction; a
 * contiguous run and a hit at the start of the basename push further up. Nothing that
 * does not match is returned at all. Ties break by shorter path, then lexicographic —
 * the same query on the same walk answers the same way.
 *
 * An empty (or whitespace-only) query is the picker's opening state: the first `limit`
 * entries in walk order, score 0, no indices.
 */
export function rankFiles(query: string, files: readonly SearchFile[], limit = 50): RankResult[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return files.slice(0, limit).map((file) => ({ file, score: 0 }));
  }
  const ranked: RankResult[] = [];
  for (const file of files) {
    const base = baseName(file.path);
    const inBase = subsequence(needle, base);
    if (inBase !== null) {
      const offset = file.path.length - base.length;
      ranked.push({
        file,
        score: scoreMatch(true, inBase, needle.length),
        indices: inBase.map((i) => i + offset),
      });
      continue;
    }
    const inPath = subsequence(needle, file.path);
    if (inPath !== null) {
      ranked.push({ file, score: scoreMatch(false, inPath, needle.length), indices: inPath });
    }
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score || a.file.path.length - b.file.path.length || lex(a.file.path, b.file.path),
  );
  return ranked.slice(0, limit);
}

/**
 * The longest path prefix every file shares, directory segments only (a shared segment
 * that is itself a filename's text is not a directory), no trailing slash — the caller
 * decides what to append. Fewer than two files have nothing in common to say, so `""`.
 */
export function commonPrefix(files: readonly SearchFile[]): string {
  if (files.length < 2) return "";
  let common = files[0].path.split("/");
  for (const file of files.slice(1)) {
    const parts = file.path.split("/");
    let at = 0;
    while (at < common.length && at < parts.length && common[at] === parts[at]) at++;
    common = common.slice(0, at);
    if (common.length === 0) return "";
  }
  return common.join("/");
}

// ─── reading @mentions out of a typed line ───

export interface Mention {
  /** The `@token` as typed, e.g. `"@Worcester"` — what completion replaces. */
  raw: string;
  /** The token without its `@` or trailing sentence punctuation, e.g. `"Worcester"`. */
  query: string;
  /** Index of the `@` in the line. */
  start: number;
  /** Index just past the token. */
  end: number;
  /** Set once the mention resolved to a file. */
  file?: SearchFile;
}

/**
 * `@` not preceded by a word character (so `a@b` stays an email), then a run of non-whitespace.
 * The word set is Unicode — `\p{L}\p{N}_`, not `\w`, which is ASCII-only and would read the `é`
 * in `café@x` as a word boundary and open a mention where the user typed an address.
 */
const MENTION = /(?<![\p{L}\p{N}_])@(\S*)/gu;
/**
 * Sentence punctuation that ends a mention when it ENDS the token: `is this a hotel?
 * @Worcester.` names `Worcester`, not `Worcester.`. Only a trailing run is cut, so the
 * dots inside a path survive — `@src/path-search.ts` keeps its extension.
 */
const TRAILING_NOISE = /[.,;:!?)\]}"'`>]+$/;

/**
 * Every `@mention` in the line, left to right. A bare `@` (nothing after it) is a mention
 * with an empty query — that is the trigger Tab completes. An `@` glued to a word in
 * front of it (`a@b`) is an address, not a mention, and neither is a token whose query is
 * itself headed by an `@` (`@@`, `@@foo`): the trigger refuses to open the picker there, so
 * a parse that DID read one would have the picker and the caption disagreeing — `@@` would
 * turn into a notice about a file called `@`. The span (`start`/`end`, and `raw`) covers the
 * token AS TYPED, sentence punctuation included, so replacing the span replaces the whole
 * stray punctuation with the completion; only `query` is cleaned for lookup.
 */
export function findMentions(line: string): Mention[] {
  const mentions: Mention[] = [];
  for (const match of line.matchAll(MENTION)) {
    const start = match.index as number;
    const typed = match[1] as string;
    const noise = typed.match(TRAILING_NOISE);
    const query = noise === null ? typed : typed.slice(0, noise.index as number);
    if (query.includes("@")) continue; // `@@` — the user's punctuation, and no file is named `@`
    mentions.push({ raw: `@${typed}`, query, start, end: start + 1 + typed.length });
  }
  return mentions;
}

// ─── the caret's @token: what the live picker is looking at ───

/** Where the caret sits relative to an `@mention`, as the picker needs it. */
export interface MentionContext {
  /** Index of the `@` in the line. */
  start: number;
  /** The token's text after the `@`, to the token's end — what ranking AND splicing use. */
  query: string;
  /** Index just past the token. */
  end: number;
}

/**
 * The `@token` the caret sits in, or undefined when it sits in none. This is `findMentions`'
 * notion of a mention restated for a CARET rather than a whole line, so the live picker and
 * the send-time resolution cannot disagree about what a mention is: an `@` with no whitespace
 * between it and the caret, not preceded by a letter, digit, underscore or another `@` (that
 * is an address, or `@@` punctuation).
 *
 * `query` and `end` run to the token's end, not to the caret. A caret in the middle of
 * `@worcester` is the user editing the middle of a word they are still spelling, and a pick
 * that replaced only `@wor` would leave `cester` dangling after it. Ranking on the whole
 * token also means the candidates never change as the caret moves within it.
 *
 * The caret must be PAST the `@` to be live: at index 0 of `"@"` nothing has been typed into
 * the mention yet, and the picker has no query to show.
 */
export function mentionContext(line: string, cursor: number): MentionContext | undefined {
  let tokenStart = cursor;
  while (tokenStart > 0 && !/\s/u.test(line[tokenStart - 1] as string)) tokenStart--;
  let tokenEnd = cursor;
  while (tokenEnd < line.length && !/\s/u.test(line[tokenEnd] as string)) tokenEnd++;
  for (let at = tokenStart; at < cursor; at++) {
    if (line[at] !== "@") continue;
    const before = line[at - 1] ?? "";
    if (/[\p{L}\p{N}_]/u.test(before) || before === "@") continue;
    if (line.slice(at + 1, cursor).includes("@")) return undefined;
    // trailing sentence punctuation is not part of the lookup, exactly as `findMentions` strips
    // it — otherwise `@beach?` shows no candidates live and then attaches anyway on send. The
    // SPAN still runs to the token's end, so replacing it takes the stray punctuation too.
    const typed = line.slice(at + 1, tokenEnd);
    const noise = typed.match(TRAILING_NOISE);
    return { start: at, query: noise === null ? typed : typed.slice(0, noise.index as number), end: tokenEnd };
  }
  return undefined;
}

/** Case-insensitive everywhere: a user spells `@worcester`, the disk says `Worcester`. */
function lookup(query: string, files: readonly SearchFile[]): SearchFile | undefined {
  const needle = query.toLowerCase();
  // a typed path (with or without the "./" display prefix) is a claim about identity — win outright
  const byPath = files.find(
    (file) => file.path.toLowerCase() === needle || file.relative.toLowerCase() === needle,
  );
  if (byPath !== undefined) return byPath;
  const exactBase = files.filter((file) => baseName(file.path).toLowerCase() === needle);
  if (exactBase.length === 1) return exactBase[0];
  // two files with the same name: guessing one of them is worse than asking
  if (exactBase.length > 1) return undefined;
  const contains = files.filter((file) => baseName(file.path).toLowerCase().includes(needle));
  return contains.length === 1 ? contains[0] : undefined;
}

/**
 * Resolve every mention in `line` against `files`, in three passes per mention: the exact
 * relative path (a typed path is never second-guessed), then the exact basename, then a
 * UNIQUE basename containing the query. Two files that match equally well stay
 * unresolved — the REPL asks rather than guesses. `unresolved` lists the queries that
 * found nothing, in typing order; the bare `@` trigger is not in it, because an empty
 * query has not failed anything yet.
 */
export function resolveMentions(
  line: string,
  files: readonly SearchFile[],
): { mentions: Mention[]; unresolved: string[] } {
  const mentions = findMentions(line);
  const unresolved: string[] = [];
  for (const mention of mentions) {
    if (mention.query === "") continue;
    const file = lookup(mention.query, files);
    if (file === undefined) unresolved.push(mention.query);
    else mention.file = file;
  }
  return { mentions, unresolved };
}

/**
 * The line without its resolved mentions — the caption is the question, the paths ride
 * as attachments. Unresolved tokens STAY, so the user sees what did not attach. Runs of
 * two or more spaces collapse to one and the ends trim; a line that was nothing but a
 * mention becomes `""`, which is an attachments-only turn.
 */
export function stripMentions(line: string, mentions: readonly Mention[]): string {
  let out = "";
  let at = 0;
  const resolved = [...mentions].filter((mention) => mention.file !== undefined);
  resolved.sort((a, b) => a.start - b.start);
  for (const mention of resolved) {
    out += line.slice(at, mention.start);
    at = mention.end;
  }
  out += line.slice(at);
  return out.replace(/ {2,}/g, " ").trim();
}

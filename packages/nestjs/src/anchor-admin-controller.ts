import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Query,
  UsePipes,
  ValidationPipe,
} from "@nestjs/common";
import {
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from "@nestjs/swagger";
// From the umbrella, not core — same rule as service.ts: the emitted .d.ts must reference only
// this package's declared dependencies (the umbrella plus its peers, and storage-pg, which this
// file imports DIRECTLY — see the note below).
import type { PgDeps } from "@triptip-org/asguard";
// The ledger's two promote-side reads, imported from storage-pg rather than from the umbrella:
// the umbrella root is deliberately pg-stack-free, and a root re-export of these functions
// would drag `pg` into every import of it. The consequence here is narrower and honest: this
// controller needs pg's read surface, so it declares the dependency itself.
import { corpusModelVersions, getVerdict, type VerdictRecord } from "@triptip-org/asguard-storage-pg";
import {
  AnchorListResult,
  AnchorRowDto,
  MODALITIES,
  PromoteBody,
  PromotePreview,
  PromoteResult,
  SuspectAnchorDto,
  SuspectsResult,
  CreateAnchorBody,
  VerdictSummary,
} from "./admin-dto";
import { AdminRequiresPgError, type AsguardAdminContext } from "./admin-context";
import { ASGUARD_ADMIN } from "./tokens";

/**
 * The pipe the two POST routes carry. PER-ROUTE on purpose — never `useGlobalPipes`: the host's
 * global pipe is the host's, and an asguard module that installs one would overrule whatever
 * validation (and transformation) the consumer already runs on every route they own. Identical
 * to `admin-controller.ts`'s — the same three options are the same contract on both controllers.
 */
const BODY_PIPE = new ValidationPipe({
  whitelist: true, // strip what no DTO property asked for — the response-shape rule, on the way in
  forbidNonWhitelisted: true, // and reject rather than silently drop: a typo'd field is a bug
  transform: true, // the handler sees the DTO class instance, not a bare body object
});

/**
 * Where a promoted anchor's vector came from — the one field that separates the cheap promote
 * from the one that pays for an embed call.
 */
type PromoteSource = "verdict-vector" | "fresh-embed";

/**
 * The verdict a promote may seed from, as far as the gate reads it: the stored vector, and
 * whether anything NAMED the encoder that produced it.
 */
interface ReusableEmbedding {
  vector: Float32Array;
  /** The verdict's own `embed_model` stamp — what the created row carries as `modelVersion`. */
  modelVersion: string;
}

/**
 * The anchor-corpus operator surface: the CRUD the design's phase-2 workflow names, the
 * suspect search behind it, and the two-route verdict→anchor loop. Everything runs on ONE
 * injected thing — the `ASGUARD_ADMIN` context — so this controller is a pure projection of
 * the armed boot: no options are read, no pool is built, nothing is closed (teardown stays
 * `TopicGuardService.onModuleDestroy`'s one job).
 *
 * Not registered by `AsguardModule` — the consumer adds this class to their own module's
 * `controllers` array, behind THEIR auth (asguard ships no auth, and these routes write the
 * corpus every live cascade scores against).
 *
 * Three rules the routes hold over the raw store:
 *
 *  1. **Writes are text-only.** Every created row's vector comes from
 *     `wiring.embedding.embed(utterance)` or from a verdict's stored embedding — no route
 *     accepts a vector, so no route can write a row the corpus's encoder did not produce.
 *
 *  2. **Provenance is opt-in.** The generic create route stamps `packId`/`packVersion` only
 *     when the caller passes them, and the promote route stamps neither — consumer-local rows
 *     are structurally out of every `removeByPack` sweep, so promoting a verdict can never
 *     hand your anchor to a pack's next re-seed.
 *
 *  3. **Storage questions are loud.** A boot with no `pgDeps` cannot answer "what did this
 *     verdict store" or "what encoders does the corpus carry" — those routes throw
 *     `AdminRequiresPgError` rather than replying from nothing.
 */
@Controller("internal/guard/anchors")
@ApiTags("anchors")
export class AnchorAdminController {
  constructor(@Inject(ASGUARD_ADMIN) private readonly admin: AsguardAdminContext) {}

  /** The corpus view: every stored row for one modality, in insertion order. */
  @Get()
  // The parameter marks are the document's inlet (openapi.ts reads them the way a booted
  // SwaggerModule does); the schemas spell what the route actually parses, not what the
  // query string carries — an integer where the read refuses non-integers, the port's
  // modality enum where the route refuses anything else.
  @ApiQuery({
    name: "modality",
    required: false,
    description: "Which corpus to read. Absent means `text` — the corpus today is text-only.",
    schema: { type: "string", enum: [...MODALITIES] },
  })
  @ApiOkResponse({
    description: "The rows stored for that modality, in insertion order.",
    type: AnchorListResult,
  })
  async list(@Query("modality") modality?: string): Promise<AnchorListResult> {
    const rows = await this.admin.stores.anchorStore.load(assertModality(modality));
    return { anchors: rows.map(toAnchorRow) };
  }

  /**
   * The suspect search: which of MY anchors does this verdict's embedding look like? The
   * operator's first question before promoting — if the verdict already sits next to an
   * `out` row, that row's cluster is where the anchor belongs, and if it sits next to an
   * `in` row at 0.95, the anchor would launder an off-topic phrasing into the in-family.
   * The read is pg-only (it needs the verdict's stored embedding), and the search is raw:
   * every row the store holds, across modalities, `anchorFilter` untouched.
   */
  @Get("near")
  @ApiQuery({
    name: "verdictId",
    required: true,
    description: "The verdict row to score the corpus against — an integer id from the ledger "
      + "(GET observability/verdicts lists the live ones).",
    schema: { type: "integer" },
  })
  @ApiQuery({
    name: "limit",
    required: false,
    description: "How many suspects to answer with. Absent leaves the port's own default (5).",
    schema: { type: "integer", minimum: 0 },
  })
  @ApiOkResponse({
    description: "The nearest rows, similarity descending — every row the store holds, "
      + "across modalities, `anchorFilter` untouched.",
    type: SuspectsResult,
  })
  async near(@Query() query: { verdictId?: string; limit?: string }): Promise<SuspectsResult> {
    const id = assertVerdictIdParam(query.verdictId, "near");
    const verdict = await this.readVerdict(id, "near");
    if (verdict.embedding === undefined) {
      throw new Error(
        `asguard: verdict ${verdict.id} carries no stored embedding — nothing to score the `
          + `corpus against (a pre-plan-9 row, or an embedding leg that never ran)`,
      );
    }
    // Unsupported `nearest` is LOUD here, unlike the preview: this route exists to search, so
    // an empty reply would read as "no suspects" — silence on a storage question is a lie.
    const store = this.admin.stores.anchorStore;
    const search = store.nearest;
    if (search === undefined) {
      throw new Error(
        `asguard: the anchor store behind this boot implements no nearest() search — the `
          + `suspect search needs a store that ranks rows by cosine`,
      );
    }
    // `.call(store, …)`, not bare `search(...)`: a method pulled off its object loses its
    // receiver, and every store's search reads its rows through `this` — an unbound call is a
    // TypeError about `undefined`, not an answer.
    const suspects = await search.call(store, verdict.embedding.vector, {
      limit: assertLimit(query.limit),
    });
    return { verdictId: verdict.id, anchors: suspects.map(toSuspect) };
  }

  /**
   * Add one hand-curated anchor. The text is embedded FRESH through the wiring's encoder —
   * the only sanctioned write-path embed outside the cascade — so the row carries the encoder
   * the corpus scores with and the corpus version the wiring composes to (a different stamp
   * would hide the row behind a consumer-pinned `anchorFilter`). Pack provenance is the
   * caller's explicit choice: pass `packId` only for a row that genuinely belongs to a pack
   * you ship.
   *
   * The body's `family` is the caller's declared intent for the cluster; the cascade scores
   * by `wiring.familyOf`, which answers `out` for any cluster the anchors config does not
   * list. When the two disagree the reply discloses the runtime's answer as `effectiveFamily`
   * — the same silent-intent-inversion disclosure the promote route carries. Agreeing replies
   * keep their exact previous key set (the field is key-absent, never null).
   */
  @Post()
  @UsePipes(BODY_PIPE)
  @ApiCreatedResponse({
    description: "The created row, cut to its seven readable fields — never the vector. When "
      + "the declared `family` disagrees with what the wiring scores the cluster by, the reply "
      + "also carries `effectiveFamily` — the runtime's answer (an unknown cluster scores "
      + "`out`).",
    type: AnchorRowDto,
  })
  async create(@Body() body: CreateAnchorBody): Promise<AnchorRowDto> {
    const row = await this.upsert(body, await this.embedFresh(body.utterance, body.modality));
    const reply = toAnchorRow(row);
    const effectiveFamily = this.admin.wiring.familyOf(body.cluster);
    if (effectiveFamily !== body.family) reply.effectiveFamily = effectiveFamily;
    return reply;
  }

  /**
   * Turn one verdict into one anchor — the loop the whole surface exists for. With a
   * `verdictId`, the reuse gate decides where the vector comes from; without one, the
   * utterance is embedded fresh (a boot with no pg can still promote, it just cannot seed
   * from a verdict).
   *
   * The write is live within `modeCacheTtlMs` (~15s); no restart — the cascade's anchors are
   * TTL-cached runtime state, so a promoted anchor reaches every instance inside the window
   * the config already runs, and centroids are recomputed on each refresh.
   */
  @Post("promote")
  @ApiOperation({
    description:
      "Promotes an utterance into the anchor corpus. With `verdictId`, the verdict's own "
        + "stored embedding is reused when it is trustworthy (its `embed_model` is known and "
        + "the corpus carries no other encoder) — otherwise the utterance is embedded fresh "
        + "through the wiring's encoder, and the reply says which happened via `source`. The "
        + "created row is consumer-local (no pack provenance, so no pack re-seed can sweep it) "
        + "and is live within `modeCacheTtlMs` (~15s); no restart.",
  })
  @UsePipes(BODY_PIPE)
  @ApiCreatedResponse({
    description: "The created row plus `source` — where its vector came from (the verdict's "
      + "own embedding, or a fresh embed through the wiring's encoder). When the declared "
      + "`family` disagrees with what the wiring scores the cluster by, the reply also carries "
      + "`effectiveFamily` — the runtime's answer (an unknown cluster scores `out`).",
    type: PromoteResult,
  })
  async promote(@Body() body: PromoteBody): Promise<PromoteResult> {
    // The two paths are kept visibly separate: reuse (a verdict's vector, its stamp) versus
    // fresh (a new embed call, the wiring encoder's stamp). The verdict is read exactly once,
    // then handed to the gate.
    const reused =
      body.verdictId === undefined
        ? undefined
        : await this.reusable(await this.readVerdict(body.verdictId, "promote"), "promote");
    const embedding: ReusableEmbedding =
      reused ?? (await this.embedFresh(body.utterance, body.modality));
    const source: PromoteSource = reused === undefined ? "fresh-embed" : "verdict-vector";
    // NO packId/packVersion — ever. A promoted anchor is consumer-local by definition: the
    // operator curated it, no pack owns it, and a pack re-seed must not sweep it. The reply
    // picks the row's six readable fields by hand and adds nothing else — no provenance key
    // can appear here even if the store grows one. ONE conditional key is allowed past that
    // rule: `effectiveFamily`, when the declared `family` disagrees with what `wiring.familyOf`
    // scores the cluster by (an unknown cluster scores `out`, so a promote into a NEW cluster
    // with `family: "in"` fails closed until the anchors config names it). Key-absent when
    // they agree — an agreeing reply keeps its exact previous key set.
    const created = await this.upsert(body, embedding);
    const effectiveFamily = this.admin.wiring.familyOf(body.cluster);
    const result: PromoteResult = {
      id: created.id,
      cluster: created.cluster,
      utterance: created.utterance,
      corpusVersion: created.corpusVersion,
      modelVersion: created.modelVersion,
      modality: created.modality,
      source,
      ...(effectiveFamily === body.family ? {} : { effectiveFamily }),
    };
    return result;
  }

  /**
   * The dry run for the route above: the verdict's deciding fields, whether its vector would
   * be reused, the corpus row it lands nearest to, and the pack-source fragment to paste.
   * Reads only — nothing is written, so the preview is free to abandon.
   */
  @Get("promote-preview")
  @ApiQuery({
    name: "verdictId",
    required: true,
    description: "The verdict row to preview — an integer id from the ledger.",
    schema: { type: "integer" },
  })
  @ApiOkResponse({
    description: "The verdict's deciding fields, whether its vector would be reused, the "
      + "nearest corpus row, and the pack-source fragment to paste. Reads only — nothing "
      + "is written.",
    type: PromotePreview,
  })
  async promotePreview(@Query("verdictId") verdictId?: string): Promise<PromotePreview> {
    const id = assertVerdictIdParam(verdictId, "promote-preview");
    const verdict = await this.readVerdict(id, "promote-preview");
    const reused = await this.reusable(verdict, "promote-preview");
    const preview: PromotePreview = {
      verdict: toVerdictSummary(verdict),
      embeddingReusable: reused !== undefined,
      packSnippet: "",
    };
    // The suggestion is best-effort by design: no stored embedding, or a store that cannot
    // search, simply means there is nothing to suggest — the preview still answers with the
    // gate's verdict and an empty template. (Only `near`, whose whole job is the search,
    // treats a missing search as an error.) The receiver rides the call for the same reason
    // `near` binds it: a pulled-off method is not the store's search anymore.
    const store = this.admin.stores.anchorStore;
    const search = store.nearest;
    const suggestion =
      verdict.embedding === undefined || search === undefined
        ? undefined
        : (await search.call(store, verdict.embedding.vector, { limit: 1 }))[0];
    if (suggestion !== undefined) {
      preview.suggestion = {
        cluster: suggestion.cluster,
        family: this.admin.wiring.familyOf(suggestion.cluster),
        similarity: suggestion.similarity,
      };
    }
    preview.packSnippet = JSON.stringify({
      // No suggestion → an empty template: the operator fills the cluster from the verdict's
      // own context, and `out` is the conservative default (a wrong `out` row adds a
      // look-alike; a wrong `in` row launders a deflection into the in-family).
      cluster: suggestion?.cluster ?? "",
      family:
        suggestion === undefined
          ? ("out" as const)
          : this.admin.wiring.familyOf(suggestion.cluster),
      // The nearest row's own utterance — the example this cluster already answers to.
      // Replace it with the verdict's phrasing when you paste: the ledger carries no raw
      // text, so the preview cannot quote the verdict itself.
      utterances: suggestion === undefined ? [] : [suggestion.utterance],
    });
    return preview;
  }

  /** Sweep one pack's rows — the re-seed step a versioned pack install runs first. */
  @Delete("pack/:packId")
  @ApiParam({
    name: "packId",
    description: "The pack whose rows to sweep — every row stamped with it, whatever its version.",
    schema: { type: "string" },
  })
  @ApiQuery({
    name: "keepVersion",
    required: false,
    description: "Spare exactly one version's rows — the bump's keep-the-old-live-until-the-new-"
      + "lands step.",
    schema: { type: "string" },
  })
  // The one-key replies carry an inline schema rather than a DTO class: a shape with no
  // fields beyond a constant boolean earns no exported type, and the document still says
  // what the wire answers with.
  @ApiOkResponse({
    description: "The sweep ran. An unknown pack deletes nothing and answers the same.",
    schema: {
      type: "object",
      required: ["swept"],
      properties: {
        swept: {
          type: "boolean",
          description: "Always true — the port deletes nothing and throws nothing.",
        },
      },
    },
  })
  async sweepPack(
    @Param("packId") packId: string,
    @Query("keepVersion") keepVersion?: string,
  ): Promise<{ swept: true }> {
    await this.admin.stores.anchorStore.removeByPack(
      packId,
      keepVersion === undefined ? {} : { keepVersion },
    );
    return { swept: true };
  }

  /** Remove one row. An unknown id deletes nothing and throws nothing (the port's own rule). */
  // DECLARED BEFORE `remove`: Nest matches routes in registration order, and `:id` would
  // swallow `pack/travel-pack` — deleting an anchor literally named "pack/travel-pack",
  // i.e. nothing, while the sweep never ran.
  @Delete(":id")
  @ApiParam({
    name: "id",
    description: "The row's id — pg's identity PK, or the memory store's `anchor-N`. An unknown "
      + "id deletes nothing and answers the same.",
    schema: { type: "string" },
  })
  @ApiOkResponse({
    description: "The remove ran.",
    schema: {
      type: "object",
      required: ["removed"],
      properties: {
        removed: {
          type: "boolean",
          description: "Always true — the port deletes nothing and throws nothing.",
        },
      },
    },
  })
  async remove(@Param("id") id: string): Promise<{ removed: true }> {
    await this.admin.stores.anchorStore.remove(id);
    return { removed: true };
  }

  // ─── internals ───────────────────────────────────────────────────────────────

  /**
   * The store's upsert, fed the two things every write route stamps the same way: the
   * wiring's live corpus version, and the vector+stamp the route above resolved.
   */
  private upsert(
    body: Pick<CreateAnchorBody, "utterance" | "cluster" | "modality" | "packId" | "packVersion">,
    embedding: ReusableEmbedding,
  ) {
    return this.admin.stores.anchorStore.upsert({
      cluster: body.cluster,
      utterance: body.utterance,
      modality: body.modality ?? "text",
      vector: embedding.vector,
      corpusVersion: this.admin.wiring.corpusVersion,
      modelVersion: embedding.modelVersion,
      // provenance rides ONLY on what the caller explicitly declared — the promote route's
      // PromoteBody has no pack fields at all, so nothing to pass there
      ...(body.packId === undefined ? {} : { packId: body.packId }),
      ...(body.packVersion === undefined ? {} : { packVersion: body.packVersion }),
    });
  }

  /** The write-path embed: fresh text through the wiring's encoder, every time, no shortcuts. */
  private async embedFresh(utterance: string, modality?: "text"): Promise<ReusableEmbedding> {
    const embedded = await this.admin.wiring.embedding.embed(utterance, {
      modality: modality ?? "text",
    });
    return { vector: embedded.vector, modelVersion: embedded.modelVersion };
  }

  /**
   * The verdict record for a route that names one — the pg read, plus the not-found ruling:
   * `getVerdict` answers `undefined` for a miss (an id is a lookup, not a filter), but an
   * operator route cannot render "nothing" as a verdict, so it becomes a loud error naming
   * the id. Negative ids reach the read (they simply name no row); non-integers never get
   * this far (`assertVerdictIdParam` refused them in the query string, the pipe refused them
   * in the body).
   */
  private async readVerdict(id: number, surface: string): Promise<VerdictRecord> {
    const verdict = await getVerdict(this.requirePg(surface), id);
    if (verdict === undefined) {
      throw new Error(
        `asguard: ${surface} found no verdict with id ${id} — the ledger has no such row `
          + `(ids are the verdict table's identity PK; check /verdicts for the live ones)`,
      );
    }
    return verdict;
  }

  /**
   * **The reuse gate.** The verdict's stored vector may seed the anchor only when the row
   * names its encoder — `embedModel` non-null is THE provenance authority (`embedding` can be
   * present with a NULL stamp: the pre-plan-9 row, or a version-less embed — and a vector
   * nobody will name must not be written into a corpus that pins one) — AND the corpus is
   * either empty (nothing to mismatch against) or single-stamped with exactly that encoder
   * (one embedding space, so the reused vector scores against its own kind). Anything else,
   * re-embed: a second embed call is cheaper than a corpus that silently mixes two spaces.
   */
  private async reusable(
    verdict: VerdictRecord,
    surface: string,
  ): Promise<ReusableEmbedding | undefined> {
    if (verdict.embedding === undefined) return undefined;
    const stamp = verdict.embedModel;
    if (stamp === null) return undefined;
    const corpus = await corpusModelVersions(this.requirePg(surface));
    const singleStamped =
      corpus.length === 0 || (corpus.length === 1 && corpus[0] === stamp);
    return singleStamped ? { vector: verdict.embedding.vector, modelVersion: stamp } : undefined;
  }

  /**
   * The pg/no-pg ruling at the route boundary: `pgDeps` is key-absent on a memory boot, and a
   * surface that cannot answer without it says so loudly — never an empty reply that reads as
   * "no such verdict" or "no suspects".
   */
  private requirePg(surface: string): PgDeps {
    if (this.admin.pgDeps === undefined) throw new AdminRequiresPgError(surface);
    return this.admin.pgDeps;
  }
}

// ─── module-level helpers (never a class member: TypeScript emits a private method into the
// package's .d.ts as a name-only `private x;` — the signature goes nowhere — and a
// non-exported MODULE-level function is elided from the emit entirely. That elision is what
// keeps pg-typed helpers out of a .d.ts this package's dependency list has to resolve. These
// also move no state: pure row-shaped projections.) ───

/** The explicit pick: the corpus's seven readable fields, never the vector, never a spread.
 * The parameter is the DTO shape, not core's `AnchorRow` — the STORE's row satisfies it
 * structurally (it carries every key named here, plus the `vector` this pick deliberately
 * drops), and core is a package this one does not depend on, so its type is not imported. */
function toAnchorRow(row: AnchorRowDto): AnchorRowDto {
  const dto: AnchorRowDto = {
    id: row.id,
    cluster: row.cluster,
    utterance: row.utterance,
    corpusVersion: row.corpusVersion,
    modelVersion: row.modelVersion,
    modality: row.modality,
  };
  if (row.packId !== undefined) dto.packId = row.packId;
  if (row.packVersion !== undefined) dto.packVersion = row.packVersion;
  return dto;
}

/**
 * The suspect's reply: the row's readable fields written key by key onto `SuspectAnchorDto`,
 * plus the one field the search adds. Same no-spread rule as every reply above — a spread of
 * the store row would carry the vector, and a spread of the DTO would leave the reply's key
 * set at the mercy of whatever `AnchorRowDto` grows next.
 */
function toSuspect(row: AnchorRowDto & { similarity: number }): SuspectAnchorDto {
  const suspect: SuspectAnchorDto = {
    id: row.id,
    cluster: row.cluster,
    utterance: row.utterance,
    corpusVersion: row.corpusVersion,
    modelVersion: row.modelVersion,
    modality: row.modality,
    similarity: row.similarity,
  };
  if (row.packId !== undefined) suspect.packId = row.packId;
  if (row.packVersion !== undefined) suspect.packVersion = row.packVersion;
  return suspect;
}

/** The verdict subset the preview shows — `lang` stays an absent key when none was recorded. */
function toVerdictSummary(verdict: VerdictRecord): VerdictSummary {
  const summary: VerdictSummary = {
    id: verdict.id,
    action: verdict.action,
    leg: verdict.leg,
    flagged: verdict.flagged,
    ...(verdict.lang === null ? {} : { lang: verdict.lang }),
  };
  return summary;
}

/**
 * The list route's modality filter. Absent is today's corpus (`text`); present-but-unknown is
 * a caller bug refused here rather than a silently empty list — `load` would filter by a
 * modality nothing was ever written under, and the operator would read that as "no rows".
 */
function assertModality(raw: string | undefined): (typeof MODALITIES)[number] {
  if (raw === undefined) return "text";
  if (!(MODALITIES as readonly string[]).includes(raw)) {
    throw new Error(
      `asguard: ?modality= must be one of ${MODALITIES.join(", ")} — received "${raw}"`,
    );
  }
  return raw as (typeof MODALITIES)[number];
}

/**
 * The suspect search's verdict id, parsed from the query string. Everything that cannot be a
 * row id is refused in this process with a message that names the parameter — a value that
 * would die inside pg must not arrive mislabeled as a pg failure.
 */
function assertVerdictIdParam(raw: string | undefined, surface: string): number {
  if (raw === undefined || raw === "") {
    throw new Error(`asguard: ${surface} needs a ?verdictId= — the verdict row to read`);
  }
  const id = Number(raw);
  if (!Number.isInteger(id)) {
    throw new Error(`asguard: ${surface}'s ?verdictId= must be an integer row id — received "${raw}"`);
  }
  return id;
}

/**
 * The suspect search's truncation. Absent leaves the PORT's own default (5) in charge — the
 * route does not restate a default the port already documents. Present-but-not-a-count is a
 * caller bug, refused here for the same reason the id is.
 */
function assertLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`asguard: ?limit= must be a non-negative integer — received "${raw}"`);
  }
  return limit;
}

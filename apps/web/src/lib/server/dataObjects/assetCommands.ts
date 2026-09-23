import {
  type MarkArtLandDb,
  assets,
  audioBindings,
  derivedAssets,
  scriptEpisodeAssets,
  scriptEpisodes,
} from "@markartland/db";
import {
  type AssetVisualSourceRef,
  AssetVisualSourceRefSchema,
  type AssetVisualSpec,
  AssetVisualSpecSchema,
  type ProjectChange,
  canonicalJsonStringify,
  mergeAssetVisualSourceRefs,
  newId,
  now,
  projectChange,
  readAssetVisualSpec,
  withAssetProvenance,
  writeAssetVisualSpec,
} from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import {
  type AssetIdentityCandidate,
  type VisualAssetType,
  resolveAssetIdentity,
} from "../assetIdentityResolver";
import { THREE_VIEW_POSE_NAMES } from "../assetPrompt";
import { deleteAssetRows, deleteDerivedAssetRows, hasPatchChanges } from "../mediaMutations";
import {
  type DomainErrorCode,
  type DomainFailure,
  type DomainSuccess,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

type AssetInput = Partial<typeof assets.$inferInsert> & {
  type: string;
  name: string;
  /** Validated version-1 visual specification; written under `structured.visualSpec`. */
  visualSpec?: AssetVisualSpec;
};
type DerivedInput = Partial<typeof derivedAssets.$inferInsert> & {
  baseAssetId: string;
  kind: string;
  name: string;
};
type AssetWriteDb = Pick<MarkArtLandDb, "select" | "insert" | "update" | "delete">;

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

/** Normalize a tag array (D-016): keep non-empty trimmed strings, drop junk,
 *  dedupe. Callers never persist dirty values and never throw on them. */
function cleanTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

export function createAsset(db: MarkArtLandDb, context: OperationContext, input: AssetInput) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const parsedVisualSpec = input.visualSpec
    ? AssetVisualSpecSchema.safeParse(input.visualSpec)
    : null;
  if (parsedVisualSpec && !parsedVisualSpec.success)
    return domainFailure("invalid_input", "visualSpec is not a valid version-1 specification");
  // A visual spec is entity-type specific; a mismatch would make every later
  // identity or reference decision read the wrong kind of facts (D-002).
  if (parsedVisualSpec?.success && parsedVisualSpec.data.kind !== input.type)
    return domainFailure("invalid_input", "visualSpec.kind must match the asset type");
  const idOwner = input.id
    ? db.select().from(assets).where(eq(assets.id, input.id)).get()
    : undefined;
  if (idOwner && idOwner.projectId !== projectId)
    return domainFailure("not_found", "Asset id belongs to another project");
  const current =
    idOwner ??
    db
      .select()
      .from(assets)
      .where(
        and(
          eq(assets.projectId, projectId),
          eq(assets.type, input.type),
          eq(assets.name, input.name),
        ),
      )
      .get();
  if (current) return domainSuccess(current, [], { reused: true });
  const timestamp = now();
  const structured = parsedVisualSpec?.success
    ? writeAssetVisualSpec(input.structured, parsedVisualSpec.data)
    : input.structured;
  const row = {
    id: input.id ?? newId("ast"),
    projectId,
    type: input.type,
    name: input.name,
    description: input.description ?? "",
    prompt: input.prompt ?? "",
    promptStatus: input.promptStatus ?? "unauthored",
    referenceImagePath: input.referenceImagePath ?? null,
    generatedImagePath: input.generatedImagePath ?? null,
    generationState: input.generationState ?? "idle",
    errorReason: input.errorReason ?? null,
    relatedScriptIds: input.relatedScriptIds ?? [],
    relatedStoryboardIds: input.relatedStoryboardIds ?? [],
    voiceId: input.voiceId ?? null,
    voiceBindState: input.voiceBindState ?? "idle",
    filePath: input.filePath ?? null,
    sheetKind: input.sheetKind ?? null,
    tags: cleanTags(input.tags),
    projectDefaultVisible: input.projectDefaultVisible ?? true,
    structured: withAssetProvenance(
      structured,
      input.generatedImagePath ? "synthesized" : "imported",
    ),
    createdAt: input.createdAt ?? timestamp,
    updatedAt: input.updatedAt ?? timestamp,
  };
  db.insert(assets).values(row).run();
  return domainSuccess(row, [projectChange("assets", { projectId, objectId: row.id })]);
}

export function updateAsset(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  patch: Partial<typeof assets.$inferInsert>,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Asset not found");
  const { id: _id, projectId: _project, createdAt: _created, ...values } = patch;
  if (values.tags !== undefined) values.tags = cleanTags(values.tags);
  // Any write to `prompt` that doesn't also explicitly set `promptStatus`
  // bypassed the standard authoring service (agent draft, manual PATCH,
  // extraction worker) — reset the status so the UI/dispatch layer never
  // mistakes it for a validated, standard-authored prompt. Only
  // `promptGeneration.ts::authorObjectPrompt`'s own write passes `promptStatus`
  // explicitly, so this can't clobber a real authoring result.
  if (values.prompt !== undefined && values.promptStatus === undefined) {
    values.promptStatus = "unauthored";
  }
  if (!hasPatchChanges(current, values)) return domainSuccess(current, [], { reused: true });
  db.update(assets)
    .set({ ...values, updatedAt: now() })
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .run();
  const value = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Asset disappeared after update");
  return domainSuccess(value, [projectChange("assets", { projectId, objectId: id })]);
}

export function importAsset(
  db: MarkArtLandDb,
  context: OperationContext,
  source: typeof assets.$inferSelect,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const timestamp = now();
  const row = {
    ...source,
    id: newId("ast"),
    projectId,
    relatedScriptIds: [],
    relatedStoryboardIds: [],
    structured: { ...source.structured, provenance: "imported" },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(assets).values(row).run();
  return domainSuccess(row, [projectChange("assets", { projectId, objectId: row.id })]);
}

export function deriveAsset(db: AssetWriteDb, context: OperationContext, input: DerivedInput) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, input.baseAssetId)))
    .get();
  if (!base) return domainFailure("invalid_relation", "Base asset does not belong to project");
  const current = input.id
    ? db
        .select()
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, input.id)))
        .get()
    : db
        .select()
        .from(derivedAssets)
        .where(
          and(
            eq(derivedAssets.projectId, projectId),
            eq(derivedAssets.baseAssetId, input.baseAssetId),
            eq(derivedAssets.kind, input.kind),
            eq(derivedAssets.name, input.name),
          ),
        )
        .get();
  if (current) return domainSuccess(current, [], { reused: true });
  const row = {
    id: input.id ?? newId("das"),
    projectId,
    baseAssetId: input.baseAssetId,
    kind: input.kind,
    name: input.name,
    prompt: input.prompt || base.prompt,
    referenceImagePath:
      input.referenceImagePath ?? base.generatedImagePath ?? base.referenceImagePath,
    generatedImagePath: input.generatedImagePath ?? null,
    generationState: input.generationState ?? "idle",
    errorReason: input.errorReason ?? null,
    usageScenario: input.usageScenario ?? "",
    tags: cleanTags(input.tags),
    createdAt: input.createdAt ?? now(),
  };
  db.insert(derivedAssets).values(row).run();
  return domainSuccess(row, [projectChange("derived_assets", { projectId, objectId: row.id })]);
}

/** Create or overwrite the three canonical pose rows for a character sheet. */
export function deriveThreeViewPoses(
  db: AssetWriteDb,
  context: OperationContext,
  baseAssetId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, baseAssetId)))
    .get();
  if (!base) return domainFailure("invalid_relation", "Base asset does not belong to project");
  if (base.type !== "character" || base.sheetKind !== "three_view") {
    return domainFailure(
      "invalid_transition",
      "Only a character asset marked three_view can derive poses",
    );
  }
  if (!base.referenceImagePath) {
    return domainFailure("invalid_transition", "A three-view asset needs a reference image");
  }

  const rows: (typeof derivedAssets.$inferSelect)[] = [];
  let reused = true;
  for (const name of THREE_VIEW_POSE_NAMES) {
    // 不再预填 buildThreeViewPosePrompt：真实提示词由统一生成服务
    //（enqueueObjectPromptGeneration 的 derived_asset 分支）按行生成。
    // 这里只以基础资产既有 prompt 作种子，与 deriveAsset 的回退语义一致。
    const prompt = base.prompt;
    const current = db
      .select()
      .from(derivedAssets)
      .where(
        and(
          eq(derivedAssets.projectId, projectId),
          eq(derivedAssets.baseAssetId, base.id),
          eq(derivedAssets.kind, "pose"),
          eq(derivedAssets.name, name),
        ),
      )
      .get();
    if (current) {
      db.update(derivedAssets)
        .set({
          prompt,
          referenceImagePath: base.referenceImagePath,
          generatedImagePath: null,
          generationState: "idle",
          errorReason: null,
        })
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, current.id)))
        .run();
      const updated = db
        .select()
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, current.id)))
        .get();
      if (!updated)
        return domainFailure("operation_failed", "Derived pose disappeared after update");
      rows.push(updated);
      continue;
    }

    reused = false;
    const row = {
      id: newId("das"),
      projectId,
      baseAssetId: base.id,
      kind: "pose",
      name,
      prompt,
      referenceImagePath: base.referenceImagePath,
      generatedImagePath: null,
      generationState: "idle",
      errorReason: null,
      usageScenario: "",
      createdAt: now(),
    };
    db.insert(derivedAssets).values(row).run();
    rows.push(row as typeof derivedAssets.$inferSelect);
  }

  return domainSuccess(rows, [projectChange("derived_assets", { projectId, objectId: base.id })], {
    reused,
  });
}

/** Fixed row name for the one-click expression-grid template (D-015 L5). */
export const EXPRESSION_GRID_NAME = "表情网格";
/** Fixed row name for the one-click costume/prop sheet template (D-015 L5). */
export const COSTUME_PROP_SHEET_NAME = "服装道具表";

type TemplateKind = "expression_grid" | "costume_prop_sheet";

/** Create-or-reuse a single derived template row. Precondition (D-012): the
 *  base asset must have a reference or generated image to work from. The real
 *  prompt is produced later by the unified generation service. */
function deriveSingleTemplate(
  db: AssetWriteDb,
  context: OperationContext,
  baseAssetId: string,
  kind: TemplateKind,
  name: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, baseAssetId)))
    .get();
  if (!base) return domainFailure("invalid_relation", "Base asset does not belong to project");
  const referenceImagePath = base.referenceImagePath ?? base.generatedImagePath;
  if (!referenceImagePath) {
    return domainFailure("invalid_transition", "Template derivation needs a reference image");
  }

  const current = db
    .select()
    .from(derivedAssets)
    .where(
      and(
        eq(derivedAssets.projectId, projectId),
        eq(derivedAssets.baseAssetId, base.id),
        eq(derivedAssets.kind, kind),
        eq(derivedAssets.name, name),
      ),
    )
    .get();
  if (current) {
    db.update(derivedAssets)
      .set({
        referenceImagePath,
        generatedImagePath: null,
        generationState: "idle",
        errorReason: null,
      })
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, current.id)))
      .run();
    const updated = db
      .select()
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, current.id)))
      .get();
    if (!updated)
      return domainFailure("operation_failed", "Derived template disappeared after update");
    return domainSuccess(updated, [], { reused: true });
  }

  const row = {
    id: newId("das"),
    projectId,
    baseAssetId: base.id,
    kind,
    name,
    prompt: base.prompt,
    referenceImagePath,
    generatedImagePath: null,
    generationState: "idle",
    errorReason: null,
    usageScenario: "",
    createdAt: now(),
  };
  db.insert(derivedAssets).values(row).run();
  return domainSuccess(
    row as typeof derivedAssets.$inferSelect,
    [projectChange("derived_assets", { projectId, objectId: base.id })],
    { reused: false },
  );
}

export function deriveExpressionGrid(
  db: AssetWriteDb,
  context: OperationContext,
  baseAssetId: string,
) {
  return deriveSingleTemplate(db, context, baseAssetId, "expression_grid", EXPRESSION_GRID_NAME);
}

export function deriveCostumePropSheet(
  db: AssetWriteDb,
  context: OperationContext,
  baseAssetId: string,
) {
  return deriveSingleTemplate(
    db,
    context,
    baseAssetId,
    "costume_prop_sheet",
    COSTUME_PROP_SHEET_NAME,
  );
}

export function updateDerivedAsset(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  patch: Partial<typeof derivedAssets.$inferInsert>,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Derived asset not found");
  const {
    id: _id,
    projectId: _project,
    baseAssetId: _base,
    createdAt: _created,
    ...values
  } = patch;
  if (values.tags !== undefined) values.tags = cleanTags(values.tags);
  // See updateAsset's identical rule: a prompt write that doesn't explicitly
  // carry promptStatus bypassed standard authoring and must not keep a stale
  // "authored" status.
  if (values.prompt !== undefined && values.promptStatus === undefined) {
    values.promptStatus = "unauthored";
  }
  if (!hasPatchChanges(current, values)) return domainSuccess(current, [], { reused: true });
  db.update(derivedAssets)
    .set(values)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
    .run();
  const value = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Derived asset disappeared after update");
  return domainSuccess(value, [projectChange("derived_assets", { projectId, objectId: id })]);
}

export function promoteDerivedAsset(
  db: MarkArtLandDb,
  context: OperationContext,
  derivedId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const variation = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, derivedId)))
    .get();
  if (!variation) return domainFailure("not_found", "Derived asset not found");
  if (!variation.generatedImagePath)
    return domainFailure("invalid_transition", "Derived asset has no generated image");
  const updated = updateAsset(db, context, variation.baseAssetId, {
    generatedImagePath: variation.generatedImagePath,
    generationState: "succeeded",
    errorReason: null,
  });
  if (!updated.ok) return updated;
  return domainSuccess(
    { baseAssetId: variation.baseAssetId, asset: updated.value },
    updated.changes,
    { reused: updated.reused },
  );
}

export function linkEpisodeAsset(
  db: MarkArtLandDb,
  context: OperationContext,
  input: { scriptEpisodeId: string; assetId: string; assetKind: "asset" | "derived_asset" },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(
      and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.scriptEpisodeId)),
    )
    .get();
  const table = input.assetKind === "asset" ? assets : derivedAssets;
  const asset = db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.id, input.assetId)))
    .get();
  if (!episode || !asset)
    return domainFailure("invalid_relation", "Episode or asset does not belong to project");
  const current = db
    .select()
    .from(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.scriptEpisodeId, input.scriptEpisodeId),
        eq(scriptEpisodeAssets.assetId, input.assetId),
        eq(scriptEpisodeAssets.assetKind, input.assetKind),
      ),
    )
    .get();
  if (current) return domainSuccess(current, [], { reused: true });
  const row = { id: newId("sea"), projectId, ...input, createdAt: now() };
  db.insert(scriptEpisodeAssets).values(row).run();
  return domainSuccess(row, [
    projectChange("assets", { projectId, scriptEpisodeId: input.scriptEpisodeId }),
  ]);
}

export function unlinkEpisodeAssets(
  db: MarkArtLandDb,
  context: OperationContext,
  scriptEpisodeId: string,
  refs?: { assetId: string; assetKind: "asset" | "derived_asset" }[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode) return domainFailure("invalid_relation", "Episode does not belong to project");
  let count = 0;
  if (!refs || refs.length === 0)
    count = db
      .delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId),
        ),
      )
      .run().changes;
  else
    for (const ref of refs)
      count += db
        .delete(scriptEpisodeAssets)
        .where(
          and(
            eq(scriptEpisodeAssets.projectId, projectId),
            eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId),
            eq(scriptEpisodeAssets.assetId, ref.assetId),
            eq(scriptEpisodeAssets.assetKind, ref.assetKind),
          ),
        )
        .run().changes;
  return domainSuccess({ count }, [projectChange("assets", { projectId, scriptEpisodeId })]);
}

export function replaceEpisodeAssets(
  db: MarkArtLandDb,
  context: OperationContext,
  scriptEpisodeId: string,
  refs: { assetId: string; assetKind: "asset" | "derived_asset" }[],
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode) return domainFailure("invalid_relation", "Episode does not belong to project");
  for (const ref of refs) {
    const table = ref.assetKind === "asset" ? assets : derivedAssets;
    const row = db
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.projectId, projectId), eq(table.id, ref.assetId)))
      .get();
    if (!row) return domainFailure("invalid_relation", `Invalid ${ref.assetKind} reference`);
  }
  const result = db.transaction((tx) => {
    tx.delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId),
        ),
      )
      .run();
    for (const ref of refs) {
      tx.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId,
          assetId: ref.assetId,
          assetKind: ref.assetKind,
          createdAt: now(),
        })
        .run();
    }
    return { count: refs.length };
  });
  return domainSuccess(result, [projectChange("assets", { projectId, scriptEpisodeId })]);
}

export function deleteAssets(
  db: MarkArtLandDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const count = deleteAssetRows(db, projectId, ids, taskCenter);
  return domainSuccess({ count }, [projectChange("assets", { projectId })]);
}
export function deleteDerivedAssets(
  db: MarkArtLandDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const count = deleteDerivedAssetRows(db, projectId, ids, taskCenter);
  return domainSuccess({ count }, [projectChange("derived_assets", { projectId })]);
}

export function createAudioBinding(
  db: MarkArtLandDb,
  context: OperationContext,
  input: Omit<typeof audioBindings.$inferInsert, "id" | "projectId" | "createdAt">,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const character = db
    .select({ id: assets.id })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, input.characterAssetId)))
    .get();
  if (!character)
    return domainFailure("invalid_relation", "Character asset does not belong to project");
  if (!input.audioAssetId) return domainFailure("invalid_relation", "Audio asset is required");
  const audio = db
    .select({ id: assets.id })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, input.audioAssetId),
        eq(assets.type, "audio"),
      ),
    )
    .get();
  if (!audio) return domainFailure("invalid_relation", "Audio asset does not belong to project");
  const row = { id: newId("abd"), projectId, ...input, createdAt: now() };
  db.insert(audioBindings).values(row).run();
  return domainSuccess(row, [
    projectChange("assets", { projectId, objectId: input.characterAssetId }),
  ]);
}

// ---------------------------------------------------------------------------
// Lock-aware visual enrichment (D-001 / D-002 / D-004)
// ---------------------------------------------------------------------------

/**
 * One deterministic extraction payload for a single asset identity.
 *
 * Media paths are deliberately absent from this surface: enrichment cannot
 * overwrite a selected/canonical image or a candidate selection pointer, and
 * cannot repoint `filePath`. The same holds for `name`, `sheetKind` and
 * `audio*` — they are not part of a visual-fact merge.
 */
export interface AssetVisualSpecEnrichmentInput {
  /** Asset type; must equal `visualSpec.kind`. */
  type: VisualAssetType;
  /** Validated version-1 specification carrying the facts to merge. */
  visualSpec: AssetVisualSpec;
  /**
   * Extraction provenance for this payload; every `contentHash` is an applied-
   * hash ledger entry. May be omitted only when `visualSpec.sourceRefs` carries
   * the same evidence.
   */
  sourceRefs?: AssetVisualSourceRef[];
  /** Direct target. Omit to let the exact/alias resolver pick or create one. */
  assetId?: string;
  /** Only fills an empty description. */
  description?: string;
  /** Only fills an empty prompt; an authored prompt is never overwritten. */
  prompt?: string;
  /** Episode joins to ensure for this asset (project-scoped, idempotent). */
  scriptEpisodeIds?: string[];
}

export interface AssetVisualSpecEnrichment {
  assetId: string;
  asset: typeof assets.$inferSelect;
  /** A new asset row was inserted by this call. */
  created: boolean;
  /** The asset row was rewritten by this call. */
  changed: boolean;
  /** Content hashes recorded by this call; a replayed payload yields none. */
  appliedSourceHashes: string[];
  /** Spec field paths this payload filled or extended. */
  appliedFields: string[];
  /** Spec field paths kept as-is because they are locked or already authored. */
  skippedFields: string[];
  /** Episode joins ensured by this call (already-present joins are reused). */
  linkedEpisodeIds: string[];
}

/**
 * DomainErrorCode cannot express the D-004 identity contract (`ambiguous_identity`
 * and the canonical-identity conflict are admission codes of their own), so this
 * command returns an additive union the route/agent layer can branch on.
 */
export type AssetEnrichmentFailureCode =
  | DomainErrorCode
  | "ambiguous_identity"
  | "identity_conflict";

export type AssetEnrichmentFailure = Omit<DomainFailure, "code"> & {
  code: AssetEnrichmentFailureCode;
};

export type AssetEnrichmentResult =
  | DomainSuccess<AssetVisualSpecEnrichment>
  | AssetEnrichmentFailure;

const COMMON_SCALAR_FIELDS = ["canonicalName"];
const COMMON_LIST_FIELDS = ["aliases", "negativeTraits"];
const VISUAL_SPEC_FACT_FIELDS: Record<VisualAssetType, { scalars: string[]; lists: string[] }> = {
  character: {
    scalars: ["silhouette", "face", "bodyProportions"],
    lists: ["immutableTraits", "defaultCostume", "signatureMarks"],
  },
  scene: {
    scalars: ["topology", "defaultTimeOfDay", "defaultWeather"],
    lists: ["anchors", "zones", "entrances", "cameraAxes"],
  },
  prop: {
    scalars: ["geometry", "material", "scale"],
    lists: ["palette", "ownerCharacterIds", "interactionConstraints"],
  },
};

/** Code-point order so merged lists never depend on the host locale. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function textOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function sortedStrings(values: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique].sort(compareText);
}

/** Append pre-sorted `extra` after `base`, dropping empties and repeats. */
function appendUnique(base: string[], extra: string[]): string[] {
  const seen = new Set(base);
  const merged = [...base];
  for (const item of extra) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    merged.push(item);
  }
  return merged;
}

/** Stable identity of one extraction reference; mirrors the shared dedupe key. */
function sourceRefKey(ref: AssetVisualSourceRef): string {
  return [ref.sourceType, ref.sourceId, ref.contentHash, ref.episodeNumber ?? ""].join("\u0000");
}

function sortedSourceRefs(refs: readonly AssetVisualSourceRef[]): AssetVisualSourceRef[] {
  const unique = new Map<string, AssetVisualSourceRef>();
  for (const ref of refs) {
    const key = sourceRefKey(ref);
    if (!unique.has(key)) unique.set(key, ref);
  }
  return [...unique.values()].sort((left, right) =>
    compareText(sourceRefKey(left), sourceRefKey(right)),
  );
}

/** Baseline for an asset that has no readable spec yet: no facts, no locks. */
function emptyVisualSpecBaseline(kind: VisualAssetType): AssetVisualSpec {
  const common = {
    version: 1 as const,
    canonicalName: "",
    aliases: [],
    sourceRefs: [],
    lockedFields: [],
    negativeTraits: [],
  };
  if (kind === "character")
    return { ...common, kind, immutableTraits: [], defaultCostume: [], signatureMarks: [] };
  if (kind === "scene")
    return { ...common, kind, anchors: [], zones: [], entrances: [], cameraAxes: [] };
  return {
    ...common,
    kind: "prop",
    palette: [],
    ownerCharacterIds: [],
    interactionConstraints: [],
  };
}

/**
 * Merge extraction facts into an existing specification without replacing a
 * lock, an already-authored value, or recorded provenance. Lists are unioned in
 * a deterministic order; scalars only fill blanks. Requires
 * `existing.kind === incoming.kind` (the command validates it).
 */
export function mergeAssetVisualSpec(
  existing: AssetVisualSpec,
  incoming: AssetVisualSpec,
  incomingSourceRefs: readonly AssetVisualSourceRef[],
): {
  spec: AssetVisualSpec;
  appliedFields: string[];
  skippedFields: string[];
  appliedSourceHashes: string[];
} {
  const locked = new Set(existing.lockedFields);
  const draft: Record<string, unknown> = { ...existing };
  const incomingRecord = incoming as unknown as Record<string, unknown>;
  const factFields = VISUAL_SPEC_FACT_FIELDS[existing.kind];
  const appliedFields: string[] = [];
  const skippedFields: string[] = [];

  for (const field of [...COMMON_SCALAR_FIELDS, ...factFields.scalars]) {
    const next = textOrEmpty(incomingRecord[field]);
    if (!next) continue;
    if (locked.has(field) || textOrEmpty(draft[field])) {
      skippedFields.push(field);
      continue;
    }
    draft[field] = next;
    appliedFields.push(field);
  }
  for (const field of [...COMMON_LIST_FIELDS, ...factFields.lists]) {
    const next = stringList(incomingRecord[field]);
    if (next.length === 0) continue;
    if (locked.has(field)) {
      skippedFields.push(field);
      continue;
    }
    const current = stringList(draft[field]);
    const merged = appendUnique(current, sortedStrings(next));
    if (merged.length === current.length) continue;
    draft[field] = merged;
    appliedFields.push(field);
  }
  // Locks are user intent, so a payload may introduce them only from scratch.
  if (existing.lockedFields.length === 0 && incoming.lockedFields.length > 0) {
    draft.lockedFields = sortedStrings(incoming.lockedFields);
    appliedFields.push("lockedFields");
  } else if (incoming.lockedFields.length > 0) {
    skippedFields.push("lockedFields");
  }

  const orderedRefs = sortedSourceRefs(incomingSourceRefs);
  const knownRefKeys = new Set(existing.sourceRefs.map(sourceRefKey));
  const mergedRefs = mergeAssetVisualSourceRefs(existing.sourceRefs, orderedRefs);
  if (mergedRefs.length !== existing.sourceRefs.length) {
    draft.sourceRefs = mergedRefs;
    appliedFields.push("sourceRefs");
  }
  const appliedSourceHashes = sortedStrings(
    orderedRefs.filter((ref) => !knownRefKeys.has(sourceRefKey(ref))).map((ref) => ref.contentHash),
  );

  return {
    spec: AssetVisualSpecSchema.parse(draft),
    appliedFields,
    skippedFields,
    appliedSourceHashes,
  };
}

/**
 * Thrown inside the enrichment transaction so a conflict discovered mid-flight
 * rolls back everything the call already wrote — including a brand-new asset row.
 */
class EnrichmentSignal extends Error {
  constructor(public readonly failure: AssetEnrichmentFailure) {
    super(`asset enrichment aborted: ${failure.code}`);
    this.name = "EnrichmentSignal";
  }
}

function enrichmentFailure(
  code: AssetEnrichmentFailureCode,
  message: string,
  options: { retryable?: boolean; details?: unknown } = {},
): AssetEnrichmentFailure {
  return {
    ok: false,
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.details === undefined ? {} : { details: options.details }),
  };
}

function enrichmentSignal(
  code: AssetEnrichmentFailureCode,
  message: string,
  details?: unknown,
): EnrichmentSignal {
  return new EnrichmentSignal(
    enrichmentFailure(code, message, details === undefined ? {} : { details }),
  );
}

/**
 * Decide which existing asset an enrichment payload belongs to, or that it must
 * create one. Every ambiguous or conflicting identity throws a rollback signal,
 * so an unidentified payload never silently lands on the wrong asset (D-004).
 */
function locateEnrichmentTarget(
  db: AssetWriteDb,
  projectId: string,
  assetId: string | undefined,
  incoming: AssetVisualSpec,
): { create: true; row: null } | { create: false; row: typeof assets.$inferSelect } {
  const candidates: AssetIdentityCandidate[] = db
    .select({
      id: assets.id,
      type: assets.type,
      name: assets.name,
      structured: assets.structured,
    })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.type, incoming.kind)))
    .all();

  let row: typeof assets.$inferSelect | null = null;
  if (assetId) {
    const explicit = db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get();
    if (!explicit) throw enrichmentSignal("not_found", "Asset does not belong to this project");
    if (explicit.type !== incoming.kind)
      throw enrichmentSignal(
        "invalid_relation",
        `Asset type ${explicit.type} cannot hold a ${incoming.kind} visual specification`,
      );
    row = explicit;
  }

  const resolution = resolveAssetIdentity({
    type: incoming.kind,
    name: incoming.canonicalName,
    candidates,
  });
  if (resolution.decision === "ambiguous")
    throw enrichmentSignal(
      "ambiguous_identity",
      `Canonical name ${incoming.canonicalName} matches several assets`,
      { candidateAssetIds: resolution.candidates.map((candidate) => candidate.assetId) },
    );
  if (resolution.decision === "create") {
    if (row)
      throw enrichmentSignal(
        "identity_conflict",
        `Asset ${row.id} does not carry the canonical identity ${incoming.canonicalName}`,
      );
  } else if (row && row.id !== resolution.assetId) {
    throw enrichmentSignal(
      "identity_conflict",
      `Canonical name ${incoming.canonicalName} already identifies asset ${resolution.assetId}`,
    );
  } else if (!row) {
    row =
      db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, resolution.assetId)))
        .get() ?? null;
    if (!row) throw enrichmentSignal("not_found", "Resolved asset is no longer available");
  }

  // A name this payload claims must not identify another asset of the same
  // type: merging it would create an unresolved alias collision (D-004).
  const otherCandidates = candidates.filter((candidate) => candidate.id !== row?.id);
  for (const name of [incoming.canonicalName, ...incoming.aliases]) {
    const claim = resolveAssetIdentity({ type: incoming.kind, name, candidates: otherCandidates });
    if (claim.decision === "ambiguous")
      throw enrichmentSignal("ambiguous_identity", `Name ${name} matches several other assets`, {
        candidateAssetIds: claim.candidates.map((candidate) => candidate.assetId),
      });
    if (claim.decision !== "create")
      throw enrichmentSignal(
        "identity_conflict",
        `Name ${name} already identifies asset ${claim.assetId}`,
      );
  }

  return row ? { create: false, row } : { create: true, row: null };
}

/**
 * Idempotent, lock-aware visual enrichment (D-001/D-002/D-004, T-E02-F03-009).
 *
 * One call = one SQLite transaction: resolve the identity (or create the asset),
 * merge only unlocked and still-empty spec fields, union aliases/sourceRefs
 * deterministically, record the applied source hashes inside
 * `structured.visualSpec.sourceRefs`, and ensure the requested episode joins.
 * Replaying the same source hash changes nothing: no duplicate asset, no
 * duplicated join, no `updatedAt` churn. Conflicts fail with a stable code and
 * leave no partial write behind.
 */
export function enrichAssetVisualSpec(
  db: MarkArtLandDb,
  context: OperationContext,
  input: AssetVisualSpecEnrichmentInput,
): AssetEnrichmentResult {
  const projectId = projectIdFrom(context);
  if (!projectId) return enrichmentFailure("invalid_input", "projectId is required");

  const parsedSpec = AssetVisualSpecSchema.safeParse(input.visualSpec);
  if (!parsedSpec.success)
    return enrichmentFailure("invalid_input", "visualSpec is not a valid version-1 specification", {
      details: parsedSpec.error.issues,
    });
  const incomingSpec = parsedSpec.data;
  if (incomingSpec.kind !== input.type)
    return enrichmentFailure("invalid_input", "visualSpec.kind must match the asset type");

  const incomingRefs: AssetVisualSourceRef[] = [];
  for (const raw of [...(input.sourceRefs ?? []), ...incomingSpec.sourceRefs]) {
    const parsed = AssetVisualSourceRefSchema.safeParse(raw);
    if (!parsed.success)
      return enrichmentFailure("invalid_input", "sourceRefs must be valid extraction references");
    incomingRefs.push(parsed.data);
  }
  const refs = sortedSourceRefs(incomingRefs);
  if (refs.length === 0)
    return enrichmentFailure(
      "invalid_input",
      "enrichment needs at least one source reference to key its idempotence",
    );

  const scriptEpisodeIds = sortedStrings(input.scriptEpisodeIds ?? []);
  const nextDescription = input.description?.trim() ?? "";
  const nextPrompt = input.prompt?.trim() ?? "";

  try {
    return db.transaction((tx) => {
      const writeDb = tx as unknown as MarkArtLandDb;
      const located = locateEnrichmentTarget(writeDb, projectId, input.assetId, incomingSpec);
      const read = readAssetVisualSpec(located.create ? undefined : located.row.structured);
      if (!located.create && read.status === "unavailable" && read.reason !== "missing")
        throw enrichmentSignal(
          "invalid_transition",
          `Stored visual specification is ${read.reason}; refusing to rewrite it`,
        );
      const merged = mergeAssetVisualSpec(
        read.status === "available" ? read.value : emptyVisualSpecBaseline(incomingSpec.kind),
        incomingSpec,
        refs,
      );

      let asset: typeof assets.$inferSelect;
      let created = false;
      let changed = false;
      if (located.create) {
        const inserted = createAsset(writeDb, context, {
          type: incomingSpec.kind,
          name: incomingSpec.canonicalName,
          description: nextDescription,
          prompt: nextPrompt,
          visualSpec: merged.spec,
        });
        if (!inserted.ok) throw new EnrichmentSignal(inserted);
        asset = inserted.value;
        created = true;
      } else {
        const existing = located.row;
        const patch: Partial<typeof assets.$inferInsert> = {};
        const structured = writeAssetVisualSpec(existing.structured, merged.spec);
        if (
          canonicalJsonStringify(structured) !== canonicalJsonStringify(existing.structured ?? {})
        )
          patch.structured = structured;
        if (!existing.description.trim() && nextDescription) patch.description = nextDescription;
        // A non-empty prompt is authored (manual lock or standard authoring);
        // enrichment only ever fills a blank one.
        if (!existing.prompt.trim() && nextPrompt) patch.prompt = nextPrompt;
        if (Object.keys(patch).length === 0) {
          asset = existing;
        } else {
          const updated = updateAsset(writeDb, context, existing.id, patch);
          if (!updated.ok) throw new EnrichmentSignal(updated);
          asset = updated.value;
          changed = updated.reused !== true;
        }
      }

      const changes: ProjectChange[] = [projectChange("assets", { projectId, objectId: asset.id })];
      const linkedEpisodeIds: string[] = [];
      let joinsCreated = false;
      for (const scriptEpisodeId of scriptEpisodeIds) {
        const link = linkEpisodeAsset(writeDb, context, {
          scriptEpisodeId,
          assetId: asset.id,
          assetKind: "asset",
        });
        if (!link.ok) throw new EnrichmentSignal(link);
        linkedEpisodeIds.push(scriptEpisodeId);
        if (link.reused !== true) joinsCreated = true;
        changes.push(...link.changes);
      }

      return domainSuccess(
        {
          assetId: asset.id,
          asset,
          created,
          changed,
          appliedSourceHashes: merged.appliedSourceHashes,
          appliedFields: merged.appliedFields,
          skippedFields: merged.skippedFields,
          linkedEpisodeIds,
        },
        changes,
        { reused: !created && !changed && !joinsCreated },
      );
    });
  } catch (error) {
    if (error instanceof EnrichmentSignal) return error.failure;
    throw error;
  }
}

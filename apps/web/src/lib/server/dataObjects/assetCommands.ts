import {
  type MarkArtLandDb,
  assets,
  audioBindings,
  derivedAssets,
  scriptEpisodeAssets,
  scriptEpisodes,
} from "@markartland/db";
import { newId, now, projectChange, withAssetProvenance } from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import {
  THREE_VIEW_POSE_NAMES,
  type ThreeViewPoseName,
  buildThreeViewPosePrompt,
} from "../assetPrompt";
import { deleteAssetRows, deleteDerivedAssetRows, hasPatchChanges } from "../mediaMutations";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

type AssetInput = Partial<typeof assets.$inferInsert> & { type: string; name: string };
type DerivedInput = Partial<typeof derivedAssets.$inferInsert> & {
  baseAssetId: string;
  kind: string;
  name: string;
};
type AssetWriteDb = Pick<MarkArtLandDb, "select" | "insert" | "update" | "delete">;

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

export function createAsset(db: MarkArtLandDb, context: OperationContext, input: AssetInput) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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
  const row = {
    id: input.id ?? newId("ast"),
    projectId,
    type: input.type,
    name: input.name,
    description: input.description ?? "",
    prompt: input.prompt ?? "",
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
    structured: withAssetProvenance(
      input.structured,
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
    const prompt = buildThreeViewPosePrompt(base.prompt, name as ThreeViewPoseName);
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

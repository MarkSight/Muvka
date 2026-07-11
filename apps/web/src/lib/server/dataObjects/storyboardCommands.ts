import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  storyboardAssets,
  storyboards,
} from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { deleteStoryboardRows } from "../mediaMutations";
import {
  type StoryboardEditPatch,
  applyStoryboardEdit,
  replaceStoryboardAssets,
  writeEpisodeStoryboardRows,
} from "../storyboardWrite";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

type Ref = { assetId: string; assetKind: "asset" | "derived_asset" };
type RelationDb = Pick<MarkArtLandDb, "select" | "insert" | "update" | "delete">;

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

export function createStoryboard(
  db: RelationDb,
  context: OperationContext,
  input: Partial<typeof storyboards.$inferInsert> & { order: number },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = {
    id: input.id ?? newId("stb"),
    projectId,
    scriptEpisodeId: input.scriptEpisodeId ?? null,
    episode: input.episode ?? 1,
    sceneNo: input.sceneNo ?? 0,
    order: input.order,
    durationSec: input.durationSec ?? 3,
    trackId: input.trackId ?? null,
    visualPrompt: input.visualPrompt ?? "",
    videoDesc: input.videoDesc ?? {},
    relatedAssetIds: input.relatedAssetIds ?? [],
    imagePath: input.imagePath ?? null,
    needsImageGeneration: input.needsImageGeneration ?? true,
    generationState: input.generationState ?? "idle",
    failureReason: input.failureReason ?? null,
    retries: input.retries ?? [],
    subtitle: input.subtitle ?? "",
    audioPath: input.audioPath ?? null,
    audioState: input.audioState ?? "idle",
    audioError: input.audioError ?? null,
    createdAt: input.createdAt ?? now(),
    updatedAt: input.updatedAt ?? now(),
  };
  db.insert(storyboards).values(row).run();
  return domainSuccess(row, [projectChange("storyboards", { projectId, objectId: row.id })]);
}

function validate(db: RelationDb, projectId: string, storyboardId: string, refs: Ref[]) {
  const board = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!board) return domainFailure("not_found", "Storyboard not found");
  for (const ref of refs) {
    const table = ref.assetKind === "asset" ? assets : derivedAssets;
    if (
      !db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.projectId, projectId), eq(table.id, ref.assetId)))
        .get()
    )
      return domainFailure("invalid_relation", `Invalid ${ref.assetKind} reference`);
  }
  return null;
}

export function replaceStoryboardAssetRefs(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  refs: Ref[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const invalid = validate(db, projectId, storyboardId, refs);
  if (invalid) return invalid;
  const unique = refs.filter(
    (ref, index) =>
      refs.findIndex(
        (candidate) => candidate.assetId === ref.assetId && candidate.assetKind === ref.assetKind,
      ) === index,
  );
  replaceStoryboardAssets(db, projectId, storyboardId, unique);
  db.update(storyboards)
    .set({ relatedAssetIds: unique.map((ref) => ref.assetId) })
    .where(eq(storyboards.id, storyboardId))
    .run();
  return domainSuccess({ count: unique.length, refs: unique }, [
    projectChange("storyboards", { projectId, objectId: storyboardId }),
  ]);
}

export function linkStoryboardAsset(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  ref: Ref,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
    .from(storyboardAssets)
    .where(eq(storyboardAssets.storyboardId, storyboardId))
    .orderBy(storyboardAssets.order)
    .all() as Ref[];
  return replaceStoryboardAssetRefs(db, context, storyboardId, [...current, ref]);
}

export function unlinkStoryboardAsset(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  ref: Ref,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
    .from(storyboardAssets)
    .where(eq(storyboardAssets.storyboardId, storyboardId))
    .orderBy(storyboardAssets.order)
    .all() as Ref[];
  return replaceStoryboardAssetRefs(
    db,
    context,
    storyboardId,
    current.filter((item) => item.assetId !== ref.assetId || item.assetKind !== ref.assetKind),
  );
}

export function writeStoryboards(
  db: MarkArtLandDb,
  context: OperationContext,
  episode: { id: string; episode: number },
  rows: Record<string, unknown>[],
  replace: boolean,
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = writeEpisodeStoryboardRows(db, projectId, episode, rows, { replace }, taskCenter);
  if ("error" in result) return domainFailure("invalid_relation", result.error);
  return domainSuccess(result, [
    projectChange("storyboards", { projectId, scriptEpisodeId: episode.id }),
  ]);
}

export function editStoryboard(
  db: MarkArtLandDb,
  context: OperationContext,
  storyboardId: string,
  patch: StoryboardEditPatch,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = applyStoryboardEdit(db, projectId, storyboardId, patch);
  if ("error" in result) return domainFailure("not_found", result.error);
  return domainSuccess(result.storyboard, [
    projectChange("storyboards", { projectId, objectId: storyboardId }),
  ]);
}

export function deleteStoryboards(
  db: MarkArtLandDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess({ count: deleteStoryboardRows(db, projectId, ids, taskCenter) }, [
    projectChange("storyboards", { projectId }),
  ]);
}

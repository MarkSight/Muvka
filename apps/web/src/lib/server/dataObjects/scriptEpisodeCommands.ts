import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  storyboards,
  videoTracks,
} from "@markartland/db";
import { ClipBriefSchema, newId, now, projectChange } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** Projection-only episode writer. The caller owns the surrounding transaction
 * and revision policy; this command only inserts the episode aggregate row. */
export function createProjectedScriptEpisode(
  db: Pick<MarkArtLandDb, "select" | "insert">,
  input: typeof scriptEpisodes.$inferInsert,
) {
  db.insert(scriptEpisodes).values(input).run();
  return db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, input.projectId), eq(scriptEpisodes.id, input.id)))
    .get();
}

/** Keep the deterministic plan→projection index in the existing workspace
 * owner. This is metadata only; generated media and candidates remain intact
 * when a plan patch removes a segment. */
export function saveProductionProjectionIndex(
  db: Pick<MarkArtLandDb, "select" | "insert" | "update">,
  input: {
    projectId: string;
    scriptEpisodeId: string;
    planId: string;
    indexValue: Record<string, unknown>;
    updatedAt: number;
  },
) {
  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, input.projectId),
        eq(episodeProductionWorkspaces.kind, "video_tracks"),
      ),
    )
    .get();
  const structured = current?.structured ?? {};
  const oldPlans = structured.productionPlans;
  const productionPlans =
    oldPlans && typeof oldPlans === "object" && !Array.isArray(oldPlans)
      ? { ...(oldPlans as Record<string, unknown>), [input.planId]: input.indexValue }
      : { [input.planId]: input.indexValue };
  if (current) {
    const previousValue =
      oldPlans && typeof oldPlans === "object" && !Array.isArray(oldPlans)
        ? (oldPlans as Record<string, unknown>)[input.planId]
        : undefined;
    if (JSON.stringify(previousValue) === JSON.stringify(input.indexValue)) {
      return { id: current.id, changed: false };
    }
    db.update(episodeProductionWorkspaces)
      .set({
        structured: { ...structured, productionPlans },
        version: current.version + 1,
        updatedAt: input.updatedAt,
      })
      .where(
        and(
          eq(episodeProductionWorkspaces.id, current.id),
          eq(episodeProductionWorkspaces.version, current.version),
        ),
      )
      .run();
    return { id: current.id, changed: true };
  }
  const id = newId("epw");
  db.insert(episodeProductionWorkspaces)
    .values({
      id,
      projectId: input.projectId,
      scriptEpisodeId: input.scriptEpisodeId,
      kind: "video_tracks",
      content: "",
      structured: { productionPlans },
      version: 1,
      updatedAt: input.updatedAt,
    })
    .run();
  return { id, changed: true };
}

export function updateScriptEpisodeState(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  patch: { extractState: string; errorReason?: string | null },
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Script episode not found");
  db.update(scriptEpisodes).set(patch).where(eq(scriptEpisodes.id, id)).run();
  const value = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, id)).get();
  if (!value) return domainFailure("operation_failed", "Script episode disappeared after update");
  return domainSuccess(value, [projectChange("script_episodes", { projectId, objectId: id })]);
}

export function deleteScriptEpisodes(
  db: MarkArtLandDb,
  context: OperationContext,
  ids: string[],
): DomainResult<{ count: number; deletedIds: string[] }> {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length === 0) return domainSuccess({ count: 0, deletedIds: [] });
  const deletedIds = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, uniqueIds)))
    .all()
    .map((row) => row.id);
  if (deletedIds.length === 0) return domainSuccess({ count: 0, deletedIds: [] });

  db.transaction((tx) => {
    tx.delete(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, projectId),
          inArray(episodeProductionWorkspaces.scriptEpisodeId, deletedIds),
        ),
      )
      .run();
    tx.delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          inArray(scriptEpisodeAssets.scriptEpisodeId, deletedIds),
        ),
      )
      .run();
    tx.update(storyboards)
      .set({ scriptEpisodeId: null })
      .where(
        and(eq(storyboards.projectId, projectId), inArray(storyboards.scriptEpisodeId, deletedIds)),
      )
      .run();
    tx.update(videoTracks)
      .set({ scriptEpisodeId: null })
      .where(
        and(eq(videoTracks.projectId, projectId), inArray(videoTracks.scriptEpisodeId, deletedIds)),
      )
      .run();
    tx.delete(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, deletedIds)))
      .run();
  });

  return domainSuccess({ count: deletedIds.length, deletedIds }, [
    projectChange("script_episodes", { projectId }),
  ]);
}

export type ClipPlanCommitResult =
  | { ok: false; error: "not_found"; message: string }
  | { ok: false; error: "missing_assets"; ids: string[] }
  | { ok: true; reused: boolean; episodeId: string; episode: number };

/** Atomically snapshots one recipe into a script episode and marks the row committed. */
export function commitClipPlanRow(
  db: MarkArtLandDb,
  projectId: string,
  rowId: string,
  batchId?: string,
): ClipPlanCommitResult {
  const workspace = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, "clip_plan")))
    .get();
  if (!workspace) return { ok: false, error: "not_found", message: "Clip plan not found" };

  const rows = Array.isArray(workspace.structured?.rows) ? workspace.structured.rows : [];
  const rowIndex = rows.findIndex(
    (candidate) =>
      candidate && typeof candidate === "object" && (candidate as { id?: unknown }).id === rowId,
  );
  if (rowIndex < 0) return { ok: false, error: "not_found", message: "Clip recipe not found" };
  const parsed = ClipBriefSchema.safeParse(rows[rowIndex]);
  if (!parsed.success) return { ok: false, error: "not_found", message: "Clip recipe is invalid" };
  const row = parsed.data;

  if (row.scriptEpisodeId) {
    const committedEpisode = db
      .select({ id: scriptEpisodes.id, episode: scriptEpisodes.episode })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, row.scriptEpisodeId)),
      )
      .get();
    if (committedEpisode) {
      return {
        ok: true,
        reused: true,
        episodeId: committedEpisode.id,
        episode: committedEpisode.episode,
      };
    }
  }

  const referencedIds = [...new Set([...row.castAssetIds, ...row.sceneAssetIds])];
  const baseIds =
    referencedIds.length > 0
      ? db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, referencedIds)))
          .all()
          .map((asset) => asset.id)
      : [];
  const derivedIds =
    referencedIds.length > 0
      ? db
          .select({ id: derivedAssets.id })
          .from(derivedAssets)
          .where(
            and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.id, referencedIds)),
          )
          .all()
          .map((asset) => asset.id)
      : [];
  const foundIds = new Set([...baseIds, ...derivedIds]);
  const missingIds = referencedIds.filter((id) => !foundIds.has(id));
  if (missingIds.length > 0) return { ok: false, error: "missing_assets", ids: missingIds };

  const episodes = db
    .select({ episode: scriptEpisodes.episode })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const episodeNumber =
    episodes.length === 0 ? 1 : Math.max(...episodes.map((episode) => episode.episode)) + 1;
  const episodeId = newId("sep");
  const committedRow = {
    ...row,
    status: "committed" as const,
    scriptEpisodeId: episodeId,
    ...(batchId?.trim() ? { batchId: batchId.trim() } : {}),
  };
  const nextRows = rows.map((candidate, index) => (index === rowIndex ? committedRow : candidate));
  const timestamp = now();

  db.transaction((tx) => {
    tx.insert(scriptEpisodes)
      .values({
        id: episodeId,
        projectId,
        episode: episodeNumber,
        name: row.title,
        content: "",
        structured: { clipBrief: committedRow },
        extractState: "idle",
        errorReason: null,
        version: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    for (const assetId of baseIds) {
      tx.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId: episodeId,
          assetId,
          assetKind: "asset",
          createdAt: timestamp,
        })
        .onConflictDoNothing()
        .run();
    }
    for (const assetId of derivedIds) {
      tx.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId: episodeId,
          assetId,
          assetKind: "derived_asset",
          createdAt: timestamp,
        })
        .onConflictDoNothing()
        .run();
    }
    tx.update(scriptWorkspaces)
      .set({
        structured: { ...workspace.structured, rows: nextRows },
        version: workspace.version + 1,
        updatedAt: timestamp,
      })
      .where(
        and(eq(scriptWorkspaces.id, workspace.id), eq(scriptWorkspaces.version, workspace.version)),
      )
      .run();
  });

  return { ok: true, reused: false, episodeId, episode: episodeNumber };
}

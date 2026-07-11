import {
  type MarkArtLandDb,
  episodeProductionWorkspaces,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboards,
  videoTracks,
} from "@markartland/db";
import { projectChange } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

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

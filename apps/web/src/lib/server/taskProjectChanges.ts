import {
  type MarkArtLandDb,
  and,
  assets,
  derivedAssets,
  eq,
  scriptEpisodeAssets,
  storyboards,
  videoTracks,
} from "@markartland/db";
import { type ProjectChange, projectChange } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { creativeDocumentTargetFromTask } from "./creativeDocumentTasks";

export function taskProjectChanges(db: MarkArtLandDb, task: TaskRow): ProjectChange[] {
  const changes: ProjectChange[] = [projectChange("tasks", { projectId: task.projectId })];
  if (task.state !== "succeeded" && task.state !== "failed" && task.state !== "cancelled") {
    return changes;
  }

  const objectId = task.relatedObject?.id;
  switch (task.type) {
    case "creative_document_generation": {
      const target = creativeDocumentTargetFromTask(task);
      const episodeId =
        typeof task.payload?.episodeId === "string" ? task.payload.episodeId : undefined;
      if (target === "skeleton" || target === "strategy") {
        changes.push(
          projectChange("script_workspace", {
            projectId: task.projectId,
            workspaceKind: target,
          }),
        );
      } else if (target === "episode_script") {
        changes.push(
          projectChange("script_episodes", {
            projectId: task.projectId,
            scriptEpisodeId: episodeId,
          }),
        );
      } else if (target === "shooting_plan") {
        changes.push(
          projectChange("episode_workspace", {
            projectId: task.projectId,
            scriptEpisodeId: episodeId,
            workspaceKind: "shooting_plan",
          }),
        );
      } else if (target === "storyboard_table") {
        changes.push(
          projectChange("storyboards", {
            projectId: task.projectId,
            scriptEpisodeId: episodeId,
          }),
          projectChange("episode_workspace", {
            projectId: task.projectId,
            scriptEpisodeId: episodeId,
            workspaceKind: "storyboard_table",
          }),
        );
      }
      break;
    }
    case "story_bible_generation":
      changes.push(projectChange("story_bible", { projectId: task.projectId }));
      changes.push(projectChange("novels", { projectId: task.projectId }));
      break;
    case "chapter_outline_generation":
      changes.push(projectChange("chapters", { projectId: task.projectId }));
      changes.push(projectChange("novels", { projectId: task.projectId }));
      break;
    case "chapter_writing":
      changes.push(projectChange("chapters", { projectId: task.projectId, objectId }));
      changes.push(projectChange("novel_memory", { projectId: task.projectId }));
      changes.push(projectChange("novels", { projectId: task.projectId }));
      break;
    case "chapter_event_extraction":
      changes.push(projectChange("chapter_events", { projectId: task.projectId }));
      break;
    case "asset_extraction":
      changes.push(projectChange("assets", { projectId: task.projectId }));
      if (task.relatedObject?.kind === "script_episode" && objectId) {
        changes.push(
          projectChange("assets", { projectId: task.projectId, scriptEpisodeId: objectId }),
        );
      }
      break;
    case "prompt_generation": {
      if (task.relatedObject?.kind === "asset") {
        changes.push(projectChange("assets", { projectId: task.projectId, objectId }));
      } else if (task.relatedObject?.kind === "derived_asset") {
        changes.push(projectChange("derived_assets", { projectId: task.projectId, objectId }));
      } else if (task.relatedObject?.kind === "storyboard") {
        const row = objectId
          ? db
              .select()
              .from(storyboards)
              .where(and(eq(storyboards.projectId, task.projectId), eq(storyboards.id, objectId)))
              .get()
          : undefined;
        changes.push(
          projectChange("storyboards", {
            projectId: task.projectId,
            scriptEpisodeId: row?.scriptEpisodeId ?? undefined,
            objectId,
          }),
        );
      } else if (task.relatedObject?.kind === "video_track") {
        const row = objectId
          ? db
              .select()
              .from(videoTracks)
              .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, objectId)))
              .get()
          : undefined;
        changes.push(
          projectChange("video_tracks", {
            projectId: task.projectId,
            scriptEpisodeId: row?.scriptEpisodeId ?? undefined,
            objectId,
          }),
        );
      }
      break;
    }
    case "asset_image_generation":
      changes.push(projectChange("assets", { projectId: task.projectId, objectId }));
      if (objectId) {
        for (const scriptEpisodeId of assetEpisodeIds(db, task.projectId, objectId, "asset")) {
          changes.push(
            projectChange("assets", { projectId: task.projectId, scriptEpisodeId, objectId }),
          );
        }
      }
      break;
    case "derived_asset_generation":
      changes.push(projectChange("derived_assets", { projectId: task.projectId, objectId }));
      if (objectId) {
        for (const scriptEpisodeId of assetEpisodeIds(
          db,
          task.projectId,
          objectId,
          "derived_asset",
        )) {
          changes.push(
            projectChange("derived_assets", {
              projectId: task.projectId,
              scriptEpisodeId,
              objectId,
            }),
          );
        }
      }
      break;
    case "storyboard_image_generation":
    case "tts_generation": {
      const row = objectId
        ? db
            .select()
            .from(storyboards)
            .where(and(eq(storyboards.projectId, task.projectId), eq(storyboards.id, objectId)))
            .get()
        : undefined;
      changes.push(
        projectChange("storyboards", {
          projectId: task.projectId,
          scriptEpisodeId: row?.scriptEpisodeId ?? undefined,
          objectId,
        }),
      );
      break;
    }
    case "video_prompt_generation":
    case "video_generation": {
      const row = objectId
        ? db
            .select()
            .from(videoTracks)
            .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, objectId)))
            .get()
        : undefined;
      changes.push(
        projectChange("video_tracks", {
          projectId: task.projectId,
          scriptEpisodeId: row?.scriptEpisodeId ?? undefined,
          objectId,
        }),
      );
      break;
    }
    case "voice_binding":
      changes.push(projectChange("assets", { projectId: task.projectId, objectId }));
      break;
    case "image_flow_generation":
    case "export":
      break;
  }
  return dedupeChanges(changes);
}

function assetEpisodeIds(
  db: MarkArtLandDb,
  projectId: string,
  assetId: string,
  assetKind: "asset" | "derived_asset",
): string[] {
  if (!assetExists(db, projectId, assetKind, assetId)) return [];
  return db
    .select({ scriptEpisodeId: scriptEpisodeAssets.scriptEpisodeId })
    .from(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.projectId, projectId),
        eq(scriptEpisodeAssets.assetId, assetId),
        eq(scriptEpisodeAssets.assetKind, assetKind),
      ),
    )
    .all()
    .filter((row) => row.scriptEpisodeId && row.scriptEpisodeId.length > 0)
    .map((row) => row.scriptEpisodeId);
}

function assetExists(
  db: MarkArtLandDb,
  projectId: string,
  assetKind: "asset" | "derived_asset",
  assetId: string,
): boolean {
  if (assetKind === "asset") {
    return !!db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get();
  }
  return !!db
    .select({ id: derivedAssets.id })
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, assetId)))
    .get();
}

function dedupeChanges(changes: ProjectChange[]): ProjectChange[] {
  const seen = new Set<string>();
  const out: ProjectChange[] = [];
  for (const change of changes) {
    const key = [
      change.domain,
      change.projectId,
      change.scriptEpisodeId ?? "",
      change.workspaceKind ?? "",
      change.objectId ?? "",
    ].join("\0");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(change);
  }
  return out;
}

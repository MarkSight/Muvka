import {
  assets,
  chapters,
  novels,
  projects,
  scriptEpisodes,
  scriptWorkspaces,
} from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
import { eq } from "drizzle-orm";

export function buildProjectTurnContext(db: MarkArtLandDb, projectId: string): string {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) return "";

  const novelRows = db.select().from(novels).where(eq(novels.projectId, projectId)).all();
  const chapterRows = db.select().from(chapters).where(eq(chapters.projectId, projectId)).all();
  const workspaceRows = db
    .select()
    .from(scriptWorkspaces)
    .where(eq(scriptWorkspaces.projectId, projectId))
    .all();
  const episodeRows = db
    .select()
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const assetRows = db.select().from(assets).where(eq(assets.projectId, projectId)).all();

  const novel = novelRows[0];
  const workspaceKinds = workspaceRows.map((row) => row.kind).join(", ") || "none";
  const defaultModels = [
    project.defaultTextModel ? `text=${project.defaultTextModel}` : null,
    project.defaultImageModel ? `image=${project.defaultImageModel}` : null,
    project.defaultVideoModel ? `video=${project.defaultVideoModel}` : null,
    project.defaultTtsModel ? `tts=${project.defaultTtsModel}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return [
    "[SYSTEM PROJECT CONTEXT]",
    "Use this as current project state for the next answer. Do not repeat it unless useful.",
    "",
    "Project model:",
    "- Project is one complete comic-drama package.",
    "- Project 1:1 SourceNovel.",
    "- Project 1:1 SeriesScript / project-level script planning.",
    "- Project 1:N ScriptEpisode.",
    "- Assets may be reused, but project and episode usage must stay explicit.",
    "",
    "Current project:",
    `- id: ${project.id}`,
    `- name: ${project.name}`,
    `- type: ${project.projectType}`,
    `- intro: ${project.intro || "(empty)"}`,
    `- genre: ${project.genre || "(empty)"}`,
    `- art style: ${project.artStyle || "(empty)"}`,
    `- director style id: ${project.directorStyleId || "(empty)"}`,
    `- target episodes: ${project.episodeCount}`,
    `- target duration: ${project.episodeDurationSec}s per episode`,
    `- video ratio: ${project.videoRatio}`,
    `- image quality: ${project.imageQuality}`,
    `- default models: ${defaultModels || "(global defaults)"}`,
    "",
    "Current content counts:",
    `- source novels: ${novelRows.length}${novel ? ` (${novel.title})` : ""}`,
    `- chapters: ${chapterRows.length}`,
    `- series script workspaces: ${workspaceKinds}`,
    `- script episodes: ${episodeRows.length}`,
    `- project assets: ${assetRows.length}`,
  ].join("\n");
}

import {
  assets,
  chapters,
  novels,
  projects,
  scriptEpisodes,
  scriptWorkspaces,
} from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
import { scenarioSourceKind } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { resolveProjectScenario } from "./scenarios";

export function buildProjectTurnContext(db: MarkArtLandDb, projectId: string): string {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) return "";
  const scenario = resolveProjectScenario(db, project.projectType);
  const sourceKind = scenarioSourceKind(scenario);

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

  return [
    "[SYSTEM PROJECT CONTEXT]",
    "Use this as current project state for the next answer. Do not repeat it unless useful.",
    "",
    "Project model:",
    // The cardinality is scenario-independent; only the seed of the chain
    // differs. Stating "comic-drama package" to a course/ad/game project told
    // the model the wrong thing about what it was producing.
    `- Project is one complete ${scenario.name} package.`,
    ...(sourceKind === "novel"
      ? ["- Project 1:1 SourceNovel."]
      : ["- No source novel: the project brief below is the seed of the whole chain."]),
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
    "- models: single global default per kind (Settings → Model Services); not project-scoped",
    "",
    "Current content counts:",
    ...(sourceKind === "novel"
      ? [
          `- source novels: ${novelRows.length}${novel ? ` (${novel.title})` : ""}`,
          `- chapters: ${chapterRows.length}`,
        ]
      : []),
    `- series script workspaces: ${workspaceKinds}`,
    `- script episodes: ${episodeRows.length}`,
    `- project assets: ${assetRows.length}`,
  ].join("\n");
}

/**
 * 生成注入 agent 提示词的「当前项目状态」文本段（`[SYSTEM PROJECT CONTEXT]`）。
 *
 * 数据通道：项目/小说/章节/剧本工作区/剧集/素材行 → 本模块 → 轮次提示词。
 * 隔离：所有查询都按 `projectId` 过滤（D-024）；projectId 查不到项目时返回空串，由调用方决定怎么处理。
 * 边界：只读，不改任何状态；各计数是「当前值」快照，不是订阅。
 * 不变量：链路基数是场景无关的（1 部源小说、1 份系列剧本、N 集、素材可复用），只有链条起点随场景类型变化；
 * 改措辞时不能写成某一种项目的专有说法——曾把「漫剧包」写给课程/广告项目，等于告诉模型它在做别的产品。
 */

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

/**
 * 组装项目上下文文本；项目行不存在时返回空串（调用方不应把它当失败）。
 * 源小说只取第一行（项目与源小说是 1:1），素材只统计数量、不列清单，避免提示词随素材增长。
 * 模型一行写「每类一个全局默认、不按项目区分」，与 `docs/fixlog/20260622-模型解析折叠为单一全局默认.md` 的口径一致。
 */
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
    // 链路基数是场景无关的，只有链条起点不同。对课程/广告/游戏项目说「漫剧包」，
    // 等于告诉模型它正在做别的产品。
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

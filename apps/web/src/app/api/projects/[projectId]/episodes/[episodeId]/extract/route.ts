/**
 * 剧本剧集资产抽取的入队入口：为一集建一个 `asset_extraction` 任务，从剧集正文与设定资料里抽视觉资产。
 *
 * 数据通道：剧集面板的「抽取资产」 → 本路由 → `taskCenter.createOrReuseActive` →
 * `asset_extraction` worker → 经 `dataObjects` 的资产命令写业务行。
 * 边界：只入队与置状态，不抽取、不校验正文的内容质量；正文为空时直接拒绝入队。
 * 不变量：一集同时只有一个活动抽取任务；`maxRetries: 0`——失败不自动重排，重跑由用户再点一次。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：必须保留
 *   `createOrReuseActive` 与 `assertTaskEntrypoint` 这条任务创建闸门。
 */
import { serverContext } from "@/lib/server/context";
import { updateScriptEpisodeState } from "@/lib/server/dataObjects/scriptEpisodeCommands";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { scriptEpisodes } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

/**
 * 为一集入队资产抽取。
 *
 * 鉴权：`requireProject`；剧集按 id + projectId 查，别人的项目 id 与不存在的 id 都返回 404。
 * 输入：无请求体。输出：`TaskSubmissionResponse` 加 `taskId`。
 * 错误：404 `not_found`、400 `episode_has_no_content`（正文去空白为空）。
 * 副作用：建一个 `asset_extraction` 任务，payload 带 `scriptEpisodeIds`；仅新建时把该集
 * `extractState` 置 `queued`，复用不重写状态。
 * 幂等：重复提交命中活动任务即复用（判重键：type + model + relatedObject + payload）。
 * 注：模型 ref 不做 `model_not_configured` 前置校验，任务行的 model 可能为空；worker 会用
 * `task.model ?? defaultTextModelName` 兜底，失败因此表现为任务失败而不是 409。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const episode = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!episode.content.trim()) {
    return NextResponse.json({ error: "episode_has_no_content" }, { status: 400 });
  }

  const submission = emptyTaskSubmission();
  assertTaskEntrypoint("asset_extraction", "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "asset_extraction",
    relatedObject: { kind: "script_episode", id: episodeId },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Extract assets from ${episode.name || `EP${episode.episode}`}`,
    payload: { scriptEpisodeIds: [episodeId] },
    maxRetries: 0,
  });
  if (!result.reused) {
    updateScriptEpisodeState(
      db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      episodeId,
      { extractState: "queued" },
    );
  }
  addTaskSubmission(submission, result);
  return NextResponse.json({ ...submission, taskId: result.task.id });
}

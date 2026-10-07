/**
 * 章节事件抽取的入队入口：为若干章各建一个 `chapter_event_extraction` 任务。
 *
 * 数据通道：小说页的章节列表 → 本路由 → `taskCenter.createOrReuseActive` → worker 抽取章节事件并写
 * `chapterEvents`（写路径归 `narrativeCommands` 与 `novelOrdering`）。
 * 边界：只筛选、入队与置状态，不抽取；哪几章能抽由 {@link selectChaptersForExtractionInStoryOrder} 决定。
 * 不变量：未写完的章不静默跳过——以 `skipped` 回给前端，让用户知道是「跳过了」而不是「失败了」。
 * 被 `apps/web/src/lib/server/agentHistoryPersistence.test.ts` 与
 *   `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：叙事写入必须留在
 *   `narrativeCommands`（本文件不得直接写叙事表），任务创建必须保留 `createOrReuseActive` 与
 *   `assertTaskEntrypoint`。
 */
import { serverContext } from "@/lib/server/context";
import { updateChapter } from "@/lib/server/dataObjects/narrativeCommands";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { textModelRefAvailable } from "@/lib/server/llm";
import { selectChaptersForExtractionInStoryOrder } from "@/lib/server/novelOrdering";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 抽取请求体：至少一章；顺序不要求，筛选阶段会按故事顺序重排。 */
const Body = z.object({ chapterIds: z.array(z.string()).min(1) });

/**
 * 为给定章节批量入队事件抽取。
 *
 * 鉴权：`requireProject`；筛选查询按 `projectId` 收窄，别的项目的章 id 不进 `eligible` 也不进
 * `skipped`，直接不出现在结果里。
 * 输入：`Body`。输出：`TaskSubmissionResponse` 加 `skipped`（请求了但没写完的章，含 `writeState`）。
 * 错误：404 `not_found`、400 `invalid_input`、409 `model_not_configured`（没有可用的文本模型）、
 *   409 `model_connection_unavailable`（默认模型的连接已停用/删除，提交前预检）。
 * 副作用：每章一个任务（去重键：type + model + relatedObject + payload）；仅新建时把该章
 * `eventState` 置 `queued`，复用不重写状态。
 * 幂等：重复提交命中活动任务即复用，同一章不会有两个抽取任务在跑。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  // 模型在循环外解析一次：所有章共用同一个 ref，去重键里的 model 才一致。
  const model = defaultModelRefForKind(db, projectId, "text");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "text" }, { status: 409 });
  }
  // 提交前预检（2026-10-07）：ref 解析得出但连接已停用/删除时，入队的每个任务都会以
  // `connection_unavailable` 秒失败——与其让任务中心堆一排必死任务，不如就地 409 给出可行动
  // 的错误。解析规则与 worker 执行时的 `resolveTextLlmForOwner` 同一链。
  if (!textModelRefAvailable(db, projectId, model)) {
    return NextResponse.json(
      { error: "model_connection_unavailable", kind: "text" },
      { status: 409 },
    );
  }
  const { eligible, skipped } = selectChaptersForExtractionInStoryOrder(
    db,
    projectId,
    parsed.data.chapterIds,
  );

  const submission = emptyTaskSubmission();
  assertTaskEntrypoint("chapter_event_extraction", "page_route");
  for (const chapter of eligible) {
    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "chapter_event_extraction",
      relatedObject: { kind: "chapter", id: chapter.id },
      model,
      description: `Extract events: ${chapter.title}`,
    });
    if (!result.reused) {
      updateChapter(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        chapter.id,
        { eventState: "queued" },
      );
    }
    addTaskSubmission(submission, result);
  }
  // 没写完的章回给前端，不静默入队——用户要能看到「这次跳过了哪几章」，而不是以为失败了。
  return NextResponse.json({ ...submission, skipped });
}

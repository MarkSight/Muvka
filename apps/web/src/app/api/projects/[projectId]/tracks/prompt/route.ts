/**
 * 视频轨的提示词生成入口（单条或批量），只负责圈定轨并把每条轨交给标准提示词服务。
 *
 * 数据通道：制作页 → 本模块逐轨调用 `promptGeneration.ts` 的 `enqueueObjectPromptGeneration` →
 * 任务中心建 `prompt_generation` 任务；轨状态迁移只反映排队/失败，提示词文本由 worker 回写。
 * 边界：本模块不持提示词模板、不解析模型、不直接改提示词列；提示词内容一律由标准服务负责。
 * 被 `apps/web/src/lib/server/promptEntryPolicy.test.ts` 按源码文本扫描：必须保留
 * `enqueueObjectPromptGeneration` 调用，且不得出现退役的旁路任务类型与直接写提示词列的调用形态。
 */
import { serverContext } from "@/lib/server/context";
import { transitionTrackGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { requireProject } from "@/lib/server/guard";
import {
  PromptGenerationError,
  enqueueObjectPromptGeneration,
} from "@/lib/server/promptGeneration";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { videoTracks } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

// 刻意不收 `model`：`enqueueObjectPromptGeneration` 对视频轨固定从轨行取模型（缺失时回退全局
// 视频默认），并忽略这个目标种类传入的 `authoringModel`，收下它等于给用户一个服务不认的选项。
const Body = z.object({
  trackIds: z.array(z.string()).min(1),
});

/**
 * 为选中的视频轨生成提示词，一条轨一个任务；批量与单条走同一条路径。
 *
 * 鉴权与隔离：`requireProject`；轨查询带 `projectId`，别家项目的 id 查不出行。
 * 输入：body 为 `Body`（本文件内定义，不导出），只有 `trackIds`。
 * 输出：任务提交结构（`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`）外加 `failures`
 * 数组，每项含 `trackId`、`code`、`message`。
 * 错误：404 `not_found`；400 `invalid_input`（body 不合法，附 `fields`）。单轨失败不返回 HTTP 错误，
 * 进 `failures`：`code` 取 `PromptGenerationError.code`，其它异常归为 `prompt_generation_failed`。
 * 副作用：建 `prompt_generation` 任务（`createOrReuseActive` 按轨 id 去重），新任务把轨迁到 `queue`；
 * 失败时先把还在 `idle`/`failed` 的轨迁到 `queue` 再迁到 `fail`，让状态机走完整条迁移。
 * 调用顺序：批量生成视频前先跑这里，`tracks/generate` 才有提示词可用。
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
  const rows = db
    .select({ id: videoTracks.id })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, parsed.data.trackIds)))
    .all();

  const submission = emptyTaskSubmission();
  const failures: Array<{ trackId: string; code: string; message: string }> = [];
  for (const row of rows) {
    try {
      const result = enqueueObjectPromptGeneration(db, taskCenter, projectId, {
        target: { kind: "video_track", id: row.id },
        mode: "regenerate",
        authoringModel: null,
      });
      if (!result.reused) {
        transitionTrackGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          row.id,
          "queue",
        );
      }
      addTaskSubmission(submission, result);
    } catch (error) {
      // 逐轨隔离：某条轨依赖闭包缺失/不合法时不能中断整批（设计缺口 #6）。
      const code = error instanceof PromptGenerationError ? error.code : "prompt_generation_failed";
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ trackId: row.id, code, message });
      const current = db
        .select({ state: videoTracks.state })
        .from(videoTracks)
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, row.id)))
        .get();
      if (current?.state === "idle" || current?.state === "failed")
        transitionTrackGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          row.id,
          "queue",
        );
      transitionTrackGeneration(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        row.id,
        "fail",
        { failureReason: message },
      );
    }
  }

  return NextResponse.json({ ...submission, failures });
}

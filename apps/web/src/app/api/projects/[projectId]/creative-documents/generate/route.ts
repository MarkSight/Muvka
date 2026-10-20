/**
 * 创作文档生成的通用入队入口：八类文档目标（骨架、策略、片段计划、分集剧本等）共用这一条路由。
 *
 * 数据通道：创作流程页与编排按钮 → 本路由 → `enqueueCreativeDocumentGeneration` →
 * `creative_document_generation` 任务 → 对应技能写工作区。
 * 边界：只入队；前置材料、目标是否已有内容、技能路由都在命令层判定。
 * 不变量：首次生成仍拒绝覆盖；仅分镜表显式 mode=repair 可进入保留原镜头的修订流程。
 * 被 `diagnosticCodeRegistry.test.ts` 按源码文本扫描：这里 `{ error: "…" }` 的静态码会进界面，
 * 必须登记三语白话。
 */
import { serverContext } from "@/lib/server/context";
import {
  CreativeDocumentTarget,
  CreativeDocumentTaskError,
  enqueueCreativeDocumentGeneration,
} from "@/lib/server/creativeDocumentTasks";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 创作文档入队请求体。`target` 取 `CreativeDocumentTarget`（共享 schema）；
 * `episodeId` 是分集相关目标的目标集——`episode_script` 缺省时自动挑集，其他分集目标缺省会 404。
 */
const Body = z
  .object({
    target: CreativeDocumentTarget,
    episodeId: z.string().min(1).optional(),
    mode: z.literal("repair").optional(),
  })
  .refine((body) => !body.mode || (body.target === "storyboard_table" && Boolean(body.episodeId)));

/**
 * 入队一次创作文档生成。
 *
 * 鉴权：`requireProject`；命令层后续的查询与写入都按 `projectId` 收窄。
 * 输入：`Body`。
 * 输出：`TaskSubmissionResponse`（批量形状，单目标任务也会走同一套字段）。
 * 错误：404 `not_found`（项目不可见、目标集不存在）；400 `invalid_input`；409：目标已有内容
 * `content_exists`、前置材料缺失、技能路由失败，具体 code 由命令层给出。
 * 副作用：建一个 `creative_document_generation` 任务（`maxRetries: 0`）；payload 带 `target`、
 * 技能名与解析出的 `workflowNodeId`/`workflowReviewGateId`。
 * 幂等：`episode_script` 按目标集判重（老任务行只带 `episodeNumber` 时按集号比），命中复用；
 * 其余目标由任务中心的 type + model + relatedObject + payload 全等判重。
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

  try {
    const { db, taskCenter } = serverContext();
    const submission = emptyTaskSubmission();
    addTaskSubmission(
      submission,
      enqueueCreativeDocumentGeneration(db, taskCenter, projectId, parsed.data),
    );
    return NextResponse.json(submission);
  } catch (error) {
    if (error instanceof CreativeDocumentTaskError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}

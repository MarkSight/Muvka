/**
 * 片段计划追加生成的入队入口：让后台 agent 产出若干条新配方，追加进 clip_plan 工作区。
 *
 * 数据通道：片段计划表 → 本路由 → `enqueueClipPlanGeneration` → `creative_document_generation`
 * 任务的 worker（skill `promo-clip-plan`）→ 追加写 `scriptWorkspaces.structured.rows`。
 * 边界：只入队，不生成、也不校验配方内容；已有配方不会被覆盖。
 * 不变量：`count` 必须落在共享常量 `PROMO_CLIP_PLAN_MIN_COUNT`~`PROMO_CLIP_PLAN_MAX_COUNT` 之间，
 *   路由与命令层各校验一次，越界都返回 400。
 * 被 `diagnosticCodeRegistry.test.ts` 按源码文本扫描：这里 `{ error: "…" }` 的静态码会进界面，
 * 必须登记三语白话。
 */
import { serverContext } from "@/lib/server/context";
import {
  CreativeDocumentTaskError,
  enqueueClipPlanGeneration,
} from "@/lib/server/creativeDocumentTasks";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { PROMO_CLIP_PLAN_MAX_COUNT, PROMO_CLIP_PLAN_MIN_COUNT } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 追加生成的请求体：`count` 是本次要新增的配方条数（取值域见共享常量），
 * `hint` 是给 agent 的补充要求，去空白后上限 2000 字符。
 */
const GenerateBody = z.object({
  count: z.number().int().min(PROMO_CLIP_PLAN_MIN_COUNT).max(PROMO_CLIP_PLAN_MAX_COUNT),
  hint: z.string().trim().max(2_000).optional(),
});

/**
 * 入队一次片段计划追加。
 *
 * 鉴权：`requireProject`；命令层按 `projectId` 找骨架工作区，跨项目拿不到。
 * 输入：`GenerateBody`。
 * 输出：202 + `{ taskId }`（生成是后台任务，不在这里等结果）。
 * 错误：404 `not_found`；400 `invalid_input`（schema 不过或命令层复核失败）；409
 * `clip_plan_skeleton_required`（还没有完整骨架工作区，先跑前面的创作文档）。
 * 副作用：建一个 `creative_document_generation` 任务（`maxRetries: 0`，失败不自动重跑）；
 * 任务 payload 带上入队时的已有配方 id 与条数，命令层据此判重。
 * 幂等：同一批配方集合重复提交会命中活动任务复用；已有集合变化后会新建任务，属于刻意行为。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = GenerateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  try {
    const result = enqueueClipPlanGeneration(db, taskCenter, projectId, parsed.data);
    return NextResponse.json({ taskId: result.task.id }, { status: 202 });
  } catch (error) {
    if (error instanceof CreativeDocumentTaskError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}

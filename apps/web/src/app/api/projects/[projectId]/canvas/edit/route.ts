/**
 * 画布节点的指令改图入口：按一句自然语言指令重跑该节点所属类型的图像生成任务。
 *
 * 数据通道：无限画布节点面板 → 本路由 → `taskCenter.createOrReuseActive` → 对应图像 worker；
 * worker 把指令折进提示词、把节点当前结果当首张参考图，库里存的提示词不动。
 * 边界：本路由不写提示词、不调 provider，也不校验指令能不能实现——只做归属校验与入队。
 * 不变量：三种节点类型各自复用自己的活动任务判重；命中复用时不得重写节点的生成状态。
 */
import { serverContext } from "@/lib/server/context";
import { updateAsset, updateDerivedAsset } from "@/lib/server/dataObjects/assetCommands";
import { transitionStoryboardGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets, derivedAssets, storyboards } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 指令改图的请求体。`model` 是编码后的模型 ref（`provider::model`），null 表示按项目取图像模型的
 * 全局默认；`instruction` 至少 1 个字符，由 worker 折进提示词。
 */
const Body = z.object({
  kind: z.enum(["asset", "derived", "storyboard"]),
  id: z.string(),
  instruction: z.string().min(1),
  model: z.string().nullable().default(null),
});

/** 画布节点类型 → 任务类型；画布管 `derived`，任务与关联对象的 kind 叫 `derived_asset`。 */
const TASK_TYPE = {
  asset: "asset_image_generation",
  derived: "derived_asset_generation",
  storyboard: "storyboard_image_generation",
} as const;

/**
 * 为画布节点入队一次指令改图。
 *
 * 鉴权：`requireProject`；节点再按 `kind` 在 `assets`/`derivedAssets`/`storyboards` 里带 `projectId`
 * 查一次，别人的项目 id 与不存在的 id 都返回 404，不区分两者。
 * 输入：`Body`；`model` 省略时用项目图像模型的全局默认，没有可用模型直接 409。
 * 输出：`TaskSubmissionResponse` 加 `taskId`；错误 code 与状态见各分支。
 * 副作用：新建任务时把节点置为 `queued`（分镜走 `queue` 迁移）；命中活动任务复用时只回报任务，不改状态。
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
  const { kind, id, instruction } = parsed.data;

  const { db, taskCenter } = serverContext();
  const model = parsed.data.model ?? defaultModelRefForKind(db, projectId, "image");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }

  // 归属校验：画布发来的 id 可能属于别的项目，跨项目 id 必须挡在入队之前。
  if (kind === "asset") {
    const row = db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.id, id), eq(assets.projectId, projectId)))
      .get();
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
  } else if (kind === "derived") {
    const row = db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.id, id), eq(derivedAssets.projectId, projectId)))
      .get();
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
  } else {
    const row = db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(and(eq(storyboards.id, id), eq(storyboards.projectId, projectId)))
      .get();
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  assertTaskEntrypoint(TASK_TYPE[kind], "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: TASK_TYPE[kind],
    relatedObject: { kind: kind === "derived" ? "derived_asset" : kind, id },
    model,
    payload: { instruction },
    description: `Edit ${kind} image: ${instruction.slice(0, 40)}`,
  });
  if (!result.reused) {
    // 只有新建任务才置 queued：复用时该任务可能正在跑，改状态会让它看起来重新排队。
    if (kind === "asset") {
      updateAsset(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        id,
        { generationState: "queued" },
      );
    } else if (kind === "derived") {
      updateDerivedAsset(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        id,
        { generationState: "queued" },
      );
    } else {
      transitionStoryboardGeneration(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        id,
        "queue",
      );
    }
  }

  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return NextResponse.json({ ...submission, taskId: result.task.id });
}

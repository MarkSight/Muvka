/**
 * 一键服装道具表：给角色建（或重置）服装道具表衍生行，并立刻排一个图像生成任务。
 *
 * 数据通道：资产详情页 → 本路由 → `deriveCostumePropSheet`（`assetCommands`）+ `taskCenter` →
 * `derived_asset_generation` worker。
 * 隔离：`requireProject`；基础资产必须属于当前项目（owner 的 `invalid_relation` 映射 404）。
 * 边界：与表情网格同一套 `deriveSingleTemplate`，差别只有 `kind` 与固定行名；本文件只管入队与响应形状。
 */

import { serverContext } from "@/lib/server/context";
import { deriveCostumePropSheet } from "@/lib/server/dataObjects/assetCommands";
import { transitionAssetGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

/**
 * 生成（或重置）服装道具表行并排一个图像生成任务。
 *
 * 鉴权与隔离：`requireProject`。
 * 输入：不读 body，目标在路径参数 `assetId`。
 * 成功：`{derivedAsset, reused, taskSubmission}`，与表情网格同一形状。
 * 错误：基础资产不属于本项目 404；没有启用的图像模型 409 `model_not_configured`；owner 的
 * `invalid_relation` 映射 404、其余 400。
 * 副作用与幂等：写或重置一行 `derivedAssets`（重置会清掉旧的生成图并把状态打回 `idle`）；
 * 任务按关联对象去重，命中 `reused: true`。入队前过 `assertTaskEntrypoint`，入口为 `page_route`。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const result = deriveCostumePropSheet(
    db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: `op_${crypto.randomUUID()}`,
    },
    assetId,
  );
  if (!result.ok) {
    const status = result.code === "invalid_relation" ? 404 : 400;
    return NextResponse.json({ error: result.code, message: result.message }, { status });
  }

  const model = defaultModelRefForKind(db, projectId, "image");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }
  assertTaskEntrypoint("derived_asset_generation", "page_route");
  const submission = emptyTaskSubmission();
  const task = taskCenter.createOrReuseActive({
    projectId,
    type: "derived_asset_generation",
    relatedObject: { kind: "derived_asset", id: result.value.id },
    model,
    description: `Generate derived image: ${result.value.name}`,
  });
  if (!task.reused) {
    transitionAssetGeneration(
      db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      { kind: "derived_asset", id: result.value.id },
      "queue",
    );
  }
  addTaskSubmission(submission, task);

  return NextResponse.json({
    derivedAsset: result.value,
    reused: result.reused ?? false,
    taskSubmission: submission,
  });
}

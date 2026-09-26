/**
 * 一键三视图：为一个三视图角色表创建（或重置）三行固定姿势衍生资产，并逐行排图像生成任务。
 *
 * 数据通道：资产详情页 → 本路由 → `deriveThreeViewPoses`（`assetCommands`）+ `taskCenter` →
 * 三个 `derived_asset_generation` 任务。
 * 隔离：`requireProject`；基础资产必须属于当前项目，且必须是 `character` + `sheetKind =
 * "three_view"` 且已有参考图（owner 校验，不满足分别 404 / 400）。
 * 边界：姿势行名与重置规则都在 owner 里；本文件负责把三行各自入队并汇总成一个任务提交响应。
 */

import { serverContext } from "@/lib/server/context";
import { deriveThreeViewPoses } from "@/lib/server/dataObjects/assetCommands";
import { transitionAssetGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

/**
 * 生成（或重置）三视图的三行姿势资产，并各排一个生成任务。
 *
 * 鉴权与隔离：`requireProject`。
 * 输入：不读 body，目标在路径参数 `assetId`。
 * 成功：`{derivedAssets, reused, taskSubmission}`——注意与另两个模板路由不同，这里返回的是数组；
 * `reused` 只在三行姿势都已存在时为 true。
 * 错误：基础资产不属于本项目 404；资产类型或参考图不满足前置条件时 400（owner 的
 * `invalid_relation` 映射 404、其余 400）；没有启用的图像模型 409 `model_not_configured`。
 * 副作用与幂等：三行姿势会被重置（参考图重指基础资产当前参考图，生成图清空，状态回 `idle`），
 * 即重新生成三视图必须显式丢弃旧产物；每个任务按各自关联对象去重。入队前过
 * `assertTaskEntrypoint`，入口为 `page_route`。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const result = deriveThreeViewPoses(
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
  for (const row of result.value) {
    const task = taskCenter.createOrReuseActive({
      projectId,
      type: "derived_asset_generation",
      relatedObject: { kind: "derived_asset", id: row.id },
      model,
      description: `Generate derived image: ${row.name}`,
    });
    if (!task.reused) {
      transitionAssetGeneration(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        { kind: "derived_asset", id: row.id },
        "queue",
      );
    }
    addTaskSubmission(submission, task);
  }

  return NextResponse.json({
    derivedAssets: result.value,
    reused: result.reused ?? false,
    taskSubmission: submission,
  });
}

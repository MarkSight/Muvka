/**
 * 资产任意视角衍生：按用户选定的视角创建（或复用）一行视角衍生资产，并排一个图像生成任务。
 *
 * 数据通道：资产详情页的视角面板 → 本路由 → `deriveViewPose`（`assetCommands`）+ `taskCenter` →
 * `derived_asset_generation` 任务。视角是确定性输入（`view_spec`），提示词清单里直接采用，不交给模型解释。
 * 隔离：`requireProject`；基础资产必须属于本项目且是角色 / 场景 / 道具，并已有参考图或生成图（owner 校验）。
 * 边界：同一基础资产下视角相同的行复用，已有生成图不被重置——新生成只追加候选。
 */
import { serverContext } from "@/lib/server/context";
import { deriveViewPose } from "@/lib/server/dataObjects/assetCommands";
import { transitionAssetGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { ViewAngleSpecSchema, newId } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

const Body = z
  .object({
    view: ViewAngleSpecSchema,
    name: z.string().trim().min(1).max(80),
    model: z.string().nullable().default(null),
  })
  .strict();

/**
 * 创建（或复用）视角衍生行并排生成任务。
 *
 * 输入：`{ view, name, model }`（strict）；`model` 缺省取项目默认图片模型。
 * 输出：200 `{ derivedAsset, reused, taskSubmission }`。
 * 错误：404 `not_found`（越权 / 基础资产不存在或类型不符）；400 `invalid_input`（schema，或基础资产还没有图）；
 * 409 `model_not_configured`。
 * 副作用：新建衍生行（复用时不写）、入队 `derived_asset_generation`；任务是新建时把衍生行置为排队。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db, taskCenter } = serverContext();
  const derived = deriveViewPose(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    { baseAssetId: assetId, view: parsed.data.view, name: parsed.data.name },
  );
  if (!derived.ok) {
    const status = derived.code === "invalid_relation" || derived.code === "not_found" ? 404 : 400;
    return NextResponse.json(
      { error: status === 404 ? "not_found" : derived.code, message: derived.message },
      { status },
    );
  }

  const model = parsed.data.model ?? defaultModelRefForKind(db, projectId, "image");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }
  assertTaskEntrypoint("derived_asset_generation", "page_route");
  const task = taskCenter.createOrReuseActive({
    projectId,
    type: "derived_asset_generation",
    relatedObject: { kind: "derived_asset", id: derived.value.id },
    model,
    description: `Generate derived image: ${derived.value.name}`,
    payload: { promptMode: "regenerate" },
  });
  if (!task.reused) {
    transitionAssetGeneration(
      db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      { kind: "derived_asset", id: derived.value.id },
      "queue",
    );
  }
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, task);
  return NextResponse.json({
    derivedAsset: derived.value,
    reused: derived.reused ?? false,
    taskSubmission: submission,
  });
}

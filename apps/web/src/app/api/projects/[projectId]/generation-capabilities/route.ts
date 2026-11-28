/**
 * 生成能力查询：读当前生效（或指定）图像/视频模型自己声明的能力位，供生成条决定控件的显隐。
 *
 * 数据通道：生成条与提示词抽屉 → 本路由 → `visibleProviderDefinitions` 给出的 `ModelDef` 声明字段，
 * 原样投影，不做二次推导。
 * 边界：只读投影，不落库、不产任务；这里不是第二套能力判断源——没有的能力就是没有，不在这里补默认值。
 * 未声明的能力按 `false` / `auto` 返回，前端按「不适用」降级（不渲染负面提示词、译文预览、参考强度控件，
 * 也不阻断提交）。
 * 不变量：`modelRef` 给了就不按启用状态过滤——「切到某个还没启用的模型看能力」是刻意支持的预览场景。
 * @see docs/designs/2026-08-12-提示词可控编辑与增强.md（D-021 只读投影接口）
 */
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { resolveModelParameterSpecsForProject } from "@/lib/server/modelParameterSpecs";
import { parseMediaModelRef } from "@/lib/server/modelRef";
import { resolveOwnerIdForProject } from "@/lib/server/providerConfigResolution";
import { visibleProviderDefinitions } from "@/lib/server/providerDefinitions";
import { PromptTargetKind, visibleModelParameterSpecs } from "@muvka/shared";
import type { ModelDef, ProviderDef } from "@muvka/shared";
import { NextResponse } from "next/server";

/** 提示词目标类别 → 解析默认模型时用的能力类别；图像类目标都看图像模型。 */
const TARGET_MODEL_KIND: Record<PromptTargetKind, "image" | "video"> = {
  asset: "image",
  derived_asset: "image",
  storyboard: "image",
  video_track: "video",
  image_flow: "image",
};

/** 本路由只涉及有生成能力声明的图像/视频模型。 */
type ModelKind = "image" | "video";
/** 带能力声明的模型定义；`Extract` 把联合类型收窄到 image/video 两支。 */
type CapabilityModel = Extract<ModelDef, { kind: "image" | "video" }>;

/**
 * 在可见定义里按 ref 找模型，连同它所属的定义（模型参数规格要按 provider id 解析）。
 *
 * ref 支持两种写法：`provider::model` 限定 provider，裸模型名按定义顺序取首个命中；只接受 `kind`
 * 匹配的声明。找不到返回 null，调用方按「能力未声明」降级。
 */
function findDeclaredModel(
  defs: readonly ProviderDef[],
  modelRef: string,
  kind: ModelKind,
): { provider: ProviderDef; model: CapabilityModel } | null {
  const { providerId: providerHint, modelName } = parseMediaModelRef(modelRef);
  for (const provider of defs) {
    if (providerHint && provider.id !== providerHint) continue;
    const model = provider.models.find(
      (candidate) => candidate.kind === kind && candidate.modelName === modelName,
    );
    if (model) return { provider, model: model as CapabilityModel };
  }
  return null;
}

/** 该 kind 下所有可见模型的 ref 与显示名，ref 用 `provider::model` 形式。 */
function modelsForKind(
  defs: readonly ProviderDef[],
  kind: ModelKind,
): { ref: string; name: string }[] {
  const options: { ref: string; name: string }[] = [];
  for (const provider of defs) {
    for (const model of provider.models) {
      if (model.kind !== kind) continue;
      options.push({ ref: `${provider.id}::${model.modelName}`, name: model.name });
    }
  }
  return options;
}

/**
 * 读目标模型的能力声明。
 *
 * 鉴权：`requireProject`，项目不可见即 404。
 * 输入：查询参数 `kind` + `id` + 可选 `modelRef`。`kind` 缺失或不在 `PromptTargetKind` 里、
 * `id` 缺失都返回 400 `invalid_input`；`id` 只做存在性校验——能力是模型级声明，与具体对象无关。
 * 输出：`{ supportsNegativePrompt, promptLanguage, referenceStrengthSupported, videoModels,
 * modelParameters, nativeAudio }`；`promptLanguage` 未声明时回 `auto`，`videoModels` 只在目标映射到视频
 * 模型时非空，`modelParameters` 只含视频模型已核实的模式无关规格（其余恒为空数组）。
 * 副作用：无；只读。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind");
  const id = url.searchParams.get("id");
  const candidateModelRef = url.searchParams.get("modelRef");
  if (!kind || !id || !PromptTargetKind.safeParse(kind).success) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const { db } = serverContext();
  const targetKind = PromptTargetKind.parse(kind);
  const modelKind = TARGET_MODEL_KIND[targetKind];

  // 定义按项目 owner 解析：下拉里列出的连接必须是该项目所属用户实际可见的那些
  //（内置定义在前、个人定义在后，id 撞车时不会解析到个人行）。
  const ownerId = resolveOwnerIdForProject(db, projectId);
  const definitions = visibleProviderDefinitions(db, ownerId);

  // 省略 modelRef 时用目标模型类别的当前默认，解析顺序：用户显式默认 → 全局默认绑定 → 首个启用的 provider。
  const effectiveRef = candidateModelRef ?? defaultModelRefForKind(db, projectId, modelKind);
  const declared = effectiveRef ? findDeclaredModel(definitions, effectiveRef, modelKind) : null;
  const model = declared?.model ?? null;
  // D-1208：只给视频目标的模式无关规格——制作页的生成模式由 worker 按素材编译，提交时不可知。
  // 规格经唯一解析入口取，已核实才可见，线上键名与证据不下发。
  const modelParameters =
    declared && modelKind === "video"
      ? visibleModelParameterSpecs(
          {
            parameters:
              resolveModelParameterSpecsForProject(
                db,
                projectId,
                declared.provider.id,
                declared.model.modelName,
              ) ?? [],
          },
          { modeAgnosticOnly: true },
        )
      : [];

  return NextResponse.json({
    supportsNegativePrompt: model?.supportsNegativePrompt === true,
    promptLanguage: model?.promptLanguage ?? "auto",
    referenceStrengthSupported: model?.referenceStrengthSupported === true,
    videoModels: modelKind === "video" ? modelsForKind(definitions, "video") : [],
    modelParameters,
    nativeAudio: model?.kind === "video" && model.supportsAudio === true,
  });
}

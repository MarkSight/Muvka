/**
 * 图片模型路由：按每个生成目标（分镜镜头、资产、衍生资产）的参考图数量选 studio 图片档位，
 * 并校验显式模型与定义声明的参考位容量。
 *
 * 数据通道：`storyboards/generate` 与 `assets/generate` 路由 → 本模块（纯决策）→ 任务 `model` 字段。
 * 边界：studio 档位（`comfyui-studio-image-*`）在家族内路由与校验，它们的参考位容量有
 * `productionProfiles.ts` 的 profile 佐证；其他 provider 的容量由调用方经 `declaredReferences`
 * 注入模型定义声明的参考位（`inputContractFromModel` 派生，见 `workers.ts` 的
 * `declaredImageReferenceLimit`）——本模块不读库，查不到声明（`null`）就原样放行。
 * 为什么存在：studio 三档各自只接固定数量的参考图，0 引用提交到参考档会静默复用模板烤图，
 * 引用数超过容量会被适配层丢图——必须在入队前按镜头选档或明确拒绝；studio 之外的模型同样可能在
 * 定义里一个参考位都没有（个人连接的图片模型恒为文生图），不判就会建出注定失败的任务。
 */
import type { MarkArtLandDb } from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { MAX_STORYBOARD_VISUAL_REFERENCES } from "../storyboardVisualReferences";
import type { AssetGenerationPlan } from "./assetGenerationPolicy";
import { compileImageGenerationRequest } from "./promptInjectionPolicy";

const STUDIO_IMAGE_PREFIX = "comfyui-studio-image-";

/**
 * studio 五档：模型名与 profile 的参考位上下限一致（见 `COMFYUI_STUDIO_IMAGE_*_GENERATION_PROFILE`）。
 * `ref*` 是 `ReferenceLatent` + cfg 1.0，只会复制 / 粘贴参考图，只用于同一人物变体与资产衍生；
 * `compose*` 是 `TextEncodeQwenImage21`，参考图经文本编码器视觉通道进入，能按提示词重新构图并保持人物。
 */
const STUDIO_TIERS = [
  { key: "t2i", min: 0, max: 0, workflowId: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i },
  { key: "ref1", min: 1, max: 1, workflowId: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1 },
  { key: "ref2", min: 1, max: 2, workflowId: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2 },
  { key: "compose1", min: 1, max: 1, workflowId: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1 },
  { key: "compose2", min: 1, max: 2, workflowId: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose2 },
] as const;

/** 出图用途：资产（变体 / 衍生，保持同一人物）与分镜图（按提示词合成新场景）用不同档位梯。 */
export type ImageRoutingPurpose = "asset" | "storyboard";

/** 各用途自动选档时依次使用的档位。 */
const TIER_KEYS_BY_PURPOSE: Record<ImageRoutingPurpose, readonly string[]> = {
  asset: ["t2i", "ref1", "ref2"],
  storyboard: ["t2i", "compose1", "compose2"],
};

/** 路由出的参考档位最多接受的引用数；再多就让用户精简而不是静默丢图。 */
export const MAX_STORYBOARD_IMAGE_REFERENCES = MAX_STORYBOARD_VISUAL_REFERENCES;

function tierModelRef(tier: (typeof STUDIO_TIERS)[number]): string {
  return `comfyui::${STUDIO_IMAGE_PREFIX}${tier.key}:${tier.workflowId}`;
}

/**
 * 工具条「模型族」选项产出的裸族 ref（不带档位与工作流 id）。族不是具体档：路由按用途档位梯
 * 落到具体档后才冻结任务（2026-10-09 族选档，docs/designs/2026-10-09-资产清单图片模型选择.md D-005）。
 */
const STUDIO_IMAGE_FAMILY_MODEL = "comfyui-studio-image";

/** 从模型引用里认出裸族 ref；可带 `comfyui::` provider 前缀。 */
function studioFamilyRefOf(modelRef: string | null): boolean {
  if (!modelRef) return false;
  const sep = modelRef.indexOf("::");
  const name = sep === -1 ? modelRef : modelRef.slice(sep + 2);
  return name === STUDIO_IMAGE_FAMILY_MODEL;
}

/** 族 ref 按用途档位梯落具体档；落档失败只可能是参考数超上限（可行动错误，不静默放行裸族名）。 */
function routeStudioFamilyTier(
  purpose: ImageRoutingPurpose,
  refCount: number,
): StoryboardImageRoute {
  if (refCount > MAX_STORYBOARD_IMAGE_REFERENCES) {
    return {
      ok: false,
      code: "too_many_references",
      message: `引用过多（${refCount} 个），请精简到 ${MAX_STORYBOARD_IMAGE_REFERENCES} 个以内`,
      referenceCount: refCount,
      max: MAX_STORYBOARD_IMAGE_REFERENCES,
    };
  }
  const allowed = TIER_KEYS_BY_PURPOSE[purpose];
  const tier = STUDIO_TIERS.find(
    (candidate) =>
      allowed.includes(candidate.key) && refCount >= candidate.min && refCount <= candidate.max,
  );
  // refCount ≤ MAX 时档位梯必命中（t2i 覆盖 0，ref1/ref2、compose1/compose2 覆盖 1–2）；
  // 兜底返回族 ref 自身与默认链的兜底同形，不会发生在当前档位表下。
  return tier
    ? { ok: true, model: tierModelRef(tier) }
    : { ok: true, model: `comfyui::${STUDIO_IMAGE_FAMILY_MODEL}` };
}

/** 从模型引用里认出 studio 档位；pin 不带工作流 id 的裸名也算同一档。 */
function studioTierOf(modelRef: string | null) {
  if (!modelRef) return null;
  const sep = modelRef.indexOf("::");
  const name = sep === -1 ? modelRef : modelRef.slice(sep + 2);
  if (!name.startsWith(STUDIO_IMAGE_PREFIX)) return null;
  const key = name.slice(STUDIO_IMAGE_PREFIX.length).split(":")[0];
  return STUDIO_TIERS.find((tier) => tier.key === key) ?? null;
}

export type StoryboardImageRoute =
  | { ok: true; model: string }
  | {
      ok: false;
      code:
        | "model_not_configured"
        | "too_many_references"
        | "reference_count_mismatch"
        | "reference_mode_not_declared"
        | "storyboard_ref_tier_not_allowed";
      message: string;
      /** 供客户端按语言组句的数值参数；`model_not_configured` 不带。 */
      referenceCount?: number;
      max?: number;
    };

/**
 * 查一个模型 ref 定义声明的参考位上限；`null` 表示查不到（未核实），调用方须原样放行。
 * 由路由注入（`workers.ts` 的 `imageModelReferenceLimit`），本模块因此保持无 IO。
 */
export type DeclaredReferenceLimitLookup = (modelRef: string) => number | null;

/**
 * 声明容量判据：模型定义的参考位是参考图能不能发出去的硬前提，不足就在建任务前拒绝。
 *
 * - 声明 0 个参考位（只声明 `text` 的模型）而要发参考图 → `reference_mode_not_declared`：
 *   出路是换模型，不是精简引用，码必须与「张数不匹配」分开（2026-10-12 图片参考容量准入 D-002）。
 * - 有参考位但不够 → `reference_count_mismatch`（带 referenceCount / max），与显式 studio 档位的
 *   既有语义一致。
 * - `null`（未核实）与 `refCount === 0` 都原样放行。
 */
function checkDeclaredReferences(input: {
  model: string;
  refCount: number;
  declaredReferenceLimit: number | null | undefined;
}): StoryboardImageRoute {
  const { model, refCount, declaredReferenceLimit } = input;
  if (declaredReferenceLimit === null || declaredReferenceLimit === undefined) {
    return { ok: true, model };
  }
  if (refCount <= declaredReferenceLimit) return { ok: true, model };
  if (declaredReferenceLimit === 0) {
    return {
      ok: false,
      code: "reference_mode_not_declared",
      message: `模型 ${model} 没有声明参考图能力，无法带参考图生成`,
      referenceCount: refCount,
      max: 0,
    };
  }
  return {
    ok: false,
    code: "reference_count_mismatch",
    message: `模型 ${model} 最多接受 ${declaredReferenceLimit} 张参考图，该目标有 ${refCount} 张`,
    referenceCount: refCount,
    max: declaredReferenceLimit,
  };
}

/**
 * 为一个生成目标决定图片模型。
 *
 * 显式族 ref（`comfyui::comfyui-studio-image`，工具条「模型族」选项）按 `purpose` 档位梯自动落档，
 * 任务冻结落档后的具体档位 ref。`requestedModel` 为空时：默认模型属于 studio 家族才按 `refCount`
 * 自动选档（资产：0 → t2i，1 → ref1，2 → ref2；分镜图：0 → t2i，1 → compose1，2 → compose2；更多
 * 拒绝）；默认是其他 provider 的模型则原样沿用，不替用户换厂商。显式模型是具体 studio 档位时校验
 * `refCount` 落在该档容量内；分镜图显式选 ref 档位直接拒绝，因为 ref 档位只会把设定板复制 / 粘贴
 * 进画面，不会按提示词构图。
 *
 * studio 档位之外的模型（个人连接、内置云模型）按调用方注入的 `declaredReferences` 再判一次声明
 * 容量：studio 分支先判完再落到这里，所以同族换档的既有码与文案一字不变。
 */
export function routeImageModelByReferenceCount(input: {
  requestedModel: string | null;
  defaultModel: string | null;
  refCount: number;
  /** 默认 `asset`；分镜入口走 {@link routeStoryboardImageModel}，它固定传 `storyboard`。 */
  purpose?: ImageRoutingPurpose;
  /** 模型定义声明的参考位上限来源；缺省或返回 `null` 视为未核实，原样放行。 */
  declaredReferences?: DeclaredReferenceLimitLookup;
}): StoryboardImageRoute {
  const { requestedModel, defaultModel, refCount, declaredReferences } = input;
  const purpose = input.purpose ?? "asset";
  if (requestedModel) {
    if (studioFamilyRefOf(requestedModel)) return routeStudioFamilyTier(purpose, refCount);
    const tier = studioTierOf(requestedModel);
    if (purpose === "storyboard" && tier && (tier.key === "ref1" || tier.key === "ref2")) {
      return {
        ok: false,
        code: "storyboard_ref_tier_not_allowed",
        message: "分镜图不能使用参考变体档位，请改用合成档位或默认模型",
        referenceCount: refCount,
      };
    }
    if (tier && (refCount < tier.min || refCount > tier.max)) {
      return {
        ok: false,
        code: "reference_count_mismatch",
        message: `当前模型需要 ${tier.max} 张参考图，该镜头有 ${refCount} 张`,
        referenceCount: refCount,
        max: tier.max,
      };
    }
    return checkDeclaredReferences({
      model: requestedModel,
      refCount,
      declaredReferenceLimit: declaredReferences?.(requestedModel),
    });
  }
  if (!defaultModel) {
    return { ok: false, code: "model_not_configured", message: "未配置图片模型" };
  }
  if (studioFamilyRefOf(defaultModel)) return routeStudioFamilyTier(purpose, refCount);
  if (!studioTierOf(defaultModel)) {
    return checkDeclaredReferences({
      model: defaultModel,
      refCount,
      declaredReferenceLimit: declaredReferences?.(defaultModel),
    });
  }
  if (refCount > MAX_STORYBOARD_IMAGE_REFERENCES) {
    return {
      ok: false,
      code: "too_many_references",
      message: `引用过多（${refCount} 个），请精简到 ${MAX_STORYBOARD_IMAGE_REFERENCES} 个以内`,
      referenceCount: refCount,
      max: MAX_STORYBOARD_IMAGE_REFERENCES,
    };
  }
  const allowed = TIER_KEYS_BY_PURPOSE[purpose];
  const tier = STUDIO_TIERS.find(
    (candidate) =>
      allowed.includes(candidate.key) && refCount >= candidate.min && refCount <= candidate.max,
  );
  return tier ? { ok: true, model: tierModelRef(tier) } : { ok: true, model: defaultModel };
}

/**
 * 分镜图提示词方言：Qwen-Image 2.1 的 t2i 与 compose 档位用 `qwen_compose`（英文 Picture N 前言、
 * 丢掉倾倒行、剔除否定句）；ref 档位与其他 provider 保持旧的 `@图N 为…` 标签。
 */
export function storyboardImagePromptDialect(
  modelRef: string | null | undefined,
): "legacy" | "qwen_compose" {
  if (studioFamilyRefOf(modelRef ?? null)) return "qwen_compose";
  const tier = studioTierOf(modelRef ?? null);
  return tier && (tier.key === "t2i" || tier.key === "compose1" || tier.key === "compose2")
    ? "qwen_compose"
    : "legacy";
}

/** 分镜入口：与资产入口共用路由实现，但固定按「合成」档位梯选档。 */
export function routeStoryboardImageModel(input: {
  requestedModel: string | null;
  defaultModel: string | null;
  refCount: number;
  declaredReferences?: DeclaredReferenceLimitLookup;
}): StoryboardImageRoute {
  return routeImageModelByReferenceCount({ ...input, purpose: "storyboard" });
}

/**
 * 数出资产 / 衍生资产一次出图必需的参考图张数：准入冻结的身份计划清单里的必需非文本素材
 * （保留身份的重生成带当前选中图，首次生成只有文本证据则为 0）。worker 的参考图来自这份清单与载体规划，
 * 不是旧材料投影；直接读计划也让路由不依赖出图时才解析的文件信任状态。
 */
export function countAssetImageReferences(plan: AssetGenerationPlan): number {
  return plan.manifest.materials.filter(
    (material) => material.required && material.modality !== "text",
  ).length;
}

/**
 * 数出分镜一次出图实际会带的参考图张数：与 worker 同源的 `compileImageGenerationRequest`
 * 投影出的材料条数。非严格编译——连续性编译失败时降级到旧材料，失败本身由准入与 worker 负责报告。
 */
export function countStoryboardImageReferences(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
): number {
  try {
    return compileImageGenerationRequest(db, {
      projectId,
      targetKind: "storyboard",
      targetId: storyboardId,
      strictContinuity: false,
    }).intent.material.length;
  } catch {
    return 0;
  }
}

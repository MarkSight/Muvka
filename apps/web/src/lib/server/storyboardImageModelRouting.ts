/**
 * 图片模型路由：按每个生成目标（分镜镜头、资产、衍生资产）的参考图数量选 studio 图片档位，
 * 并校验显式模型的参考位容量。
 *
 * 数据通道：`storyboards/generate` 与 `assets/generate` 路由 → 本模块（纯决策）→ 任务 `model` 字段。
 * 边界：只在 studio 图片家族（`comfyui-studio-image-*`）内路由与校验，它们的参考位容量有
 * `productionProfiles.ts` 的 profile 佐证；其他 provider 的容量未核实，原样放行。
 * 为什么存在：studio 三档各自只接固定数量的参考图，0 引用提交到参考档会静默复用模板烤图，
 * 引用数超过容量会被适配层丢图——必须在入队前按镜头选档或明确拒绝。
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
        | "storyboard_ref_tier_not_allowed";
      message: string;
      /** 供客户端按语言组句的数值参数；`model_not_configured` 不带。 */
      referenceCount?: number;
      max?: number;
    };

/**
 * 为一个生成目标决定图片模型。
 *
 * `requestedModel` 为空时：默认模型属于 studio 家族才按 `refCount` 自动选档（资产：0 → t2i，1 → ref1，
 * 2 → ref2；分镜图：0 → t2i，1 → compose1，2 → compose2；更多拒绝）；默认是其他 provider 的模型则原样沿用，
 * 不替用户换厂商。显式模型属于 studio 家族时校验 `refCount` 落在该档容量内；分镜图显式选 ref 档位直接拒绝，
 * 因为 ref 档位只会把设定板复制 / 粘贴进画面，不会按提示词构图。
 */
export function routeImageModelByReferenceCount(input: {
  requestedModel: string | null;
  defaultModel: string | null;
  refCount: number;
  /** 默认 `asset`；分镜入口走 {@link routeStoryboardImageModel}，它固定传 `storyboard`。 */
  purpose?: ImageRoutingPurpose;
}): StoryboardImageRoute {
  const { requestedModel, defaultModel, refCount } = input;
  const purpose = input.purpose ?? "asset";
  if (requestedModel) {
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
    return { ok: true, model: requestedModel };
  }
  if (!defaultModel) {
    return { ok: false, code: "model_not_configured", message: "未配置图片模型" };
  }
  if (!studioTierOf(defaultModel)) return { ok: true, model: defaultModel };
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

/**
 * 分镜图模型路由：按每个镜头的参考图数量选 studio 图片档位，并校验显式模型的参考位容量。
 *
 * 数据通道：`storyboards/generate` 路由 → 本模块（纯决策）→ 任务 `model` 字段。
 * 边界：只在 studio 图片家族（`comfyui-studio-image-*`）内路由与校验，它们的参考位容量有
 * `productionProfiles.ts` 的 profile 佐证；其他 provider 的容量未核实，原样放行。
 * 为什么存在：studio 三档各自只接固定数量的参考图，0 引用提交到参考档会静默复用模板烤图，
 * 引用数超过容量会被适配层丢图——必须在入队前按镜头选档或明确拒绝。
 */
import type { MarkArtLandDb } from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { compileImageGenerationRequest } from "./promptInjectionPolicy";

const STUDIO_IMAGE_PREFIX = "comfyui-studio-image-";

/** studio 三档：模型名与 profile 的参考位上下限一致（见 `COMFYUI_STUDIO_IMAGE_*_GENERATION_PROFILE`）。 */
const STUDIO_TIERS = [
  { key: "t2i", min: 0, max: 0, workflowId: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i },
  { key: "ref1", min: 1, max: 1, workflowId: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1 },
  { key: "ref2", min: 1, max: 2, workflowId: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2 },
] as const;

/** 路由出的参考档位最多接受的引用数；再多就让用户精简而不是静默丢图。 */
export const MAX_STORYBOARD_IMAGE_REFERENCES = 2;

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
      code: "model_not_configured" | "too_many_references" | "reference_count_mismatch";
      message: string;
    };

/**
 * 为一个镜头决定图片模型。
 *
 * `requestedModel` 为空时：默认模型属于 studio 家族才按 `refCount` 自动选档（0 → t2i，1 → ref1，
 * 2 → ref2，更多拒绝）；默认是其他 provider 的模型则原样沿用，不替用户换厂商。
 * 显式模型属于 studio 家族时校验 `refCount` 落在该档容量内。
 */
export function routeStoryboardImageModel(input: {
  requestedModel: string | null;
  defaultModel: string | null;
  refCount: number;
}): StoryboardImageRoute {
  const { requestedModel, defaultModel, refCount } = input;
  if (requestedModel) {
    const tier = studioTierOf(requestedModel);
    if (tier && (refCount < tier.min || refCount > tier.max)) {
      return {
        ok: false,
        code: "reference_count_mismatch",
        message: `当前模型需要 ${tier.max} 张参考图，该镜头有 ${refCount} 张`,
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
    };
  }
  const tier = STUDIO_TIERS.find(
    (candidate) => refCount >= candidate.min && refCount <= candidate.max,
  );
  return tier ? { ok: true, model: tierModelRef(tier) } : { ok: true, model: defaultModel };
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

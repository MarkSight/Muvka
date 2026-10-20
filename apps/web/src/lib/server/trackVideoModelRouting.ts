/**
 * 视频提交的素材选档：当前首尾帧 → 已登记 H3 家族内的具体工作流 → 冻结任务模型。
 * 只处理默认选择；显式选择、未知工作流、其他 provider 原样保留。
 * 工作流 ID 来自部署 profile，不从显示名称猜能力；连续性与首帧批准仍由原准入 owner 判定。
 */
import type { MuvkaDb } from "@muvka/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS as ids } from "@muvka/providers";
import { computeTrackReferences } from "./trackReferenceSync";

const FAMILIES = [
  {
    prefix: "comfyui-minimax-h3-studio-",
    tiers: {
      t2v: ids.studioVideoT2v,
      i2v: ids.studioVideoI2v,
      fl2v: ids.studioVideoFl2v,
      lipsync: ids.studioVideoLipsync,
    },
  },
  {
    prefix: "comfyui-minimax-h3-configa-",
    tiers: { t2v: ids.h3ConfigAT2v, i2v: ids.h3ConfigAI2v, ref2va: ids.h3ConfigARef2va },
  },
] as const;

function videoFamily(modelRef: string | null, defaultWorkflowId?: string) {
  if (!modelRef) return undefined;
  const parts = modelRef.split("::");
  if (parts.length > 1 && parts[0] !== "comfyui") return undefined;
  const [model, explicitPin] = (parts.at(-1) ?? "").split(":");
  const pin = explicitPin ?? (model === "comfyui-video" ? defaultWorkflowId : undefined);
  return FAMILIES.find((family) =>
    pin
      ? Object.values(family.tiers).some((id) => id === pin)
      : Object.keys(family.tiers).some((mode) => model === `${family.prefix}${mode}`),
  );
}

/** null 素材表示无法确认当前输入，保持原模型；空数组才是已确认无首帧。 */
export function routeVideoModelByMaterials(input: {
  requestedModel?: string | null;
  defaultModel: string | null;
  references: readonly { role: string }[] | null;
  defaultWorkflowId?: string;
}): string | null {
  if (input.requestedModel) return input.requestedModel;
  const family = videoFamily(input.defaultModel, input.defaultWorkflowId);
  if (!family || !input.references) return input.defaultModel;
  const first = input.references.some((ref) => ref.role === "first_frame");
  const last = input.references.some((ref) => ref.role === "last_frame");
  const mode = first ? (last && "fl2v" in family.tiers ? "fl2v" : "i2v") : "t2v";
  const workflowId =
    mode === "fl2v" && "fl2v" in family.tiers
      ? family.tiers.fl2v
      : family.tiers[mode === "t2v" ? "t2v" : "i2v"];
  return `comfyui::${family.prefix}${mode}:${workflowId}`;
}

/** 复用参考同步的当前分镜读取口径；非自动 H3 不额外查询，读取异常交给调用方报告。 */
export function routeTrackVideoModel(
  db: MuvkaDb,
  input: {
    projectId: string;
    trackId: string;
    requestedModel: string | null;
    defaultModel: string | null;
    resolveDefaultWorkflowId: () => string;
  },
): string | null {
  if (input.requestedModel) return input.requestedModel;
  // 通用默认引用沿用派发 owner 的工作流解析，只在解析到已登记 H3 时做家族内自动选档。
  const defaultWorkflowId =
    input.defaultModel === "comfyui::comfyui-video" || input.defaultModel === "comfyui-video"
      ? input.resolveDefaultWorkflowId()
      : undefined;
  if (!videoFamily(input.defaultModel, defaultWorkflowId)) return input.defaultModel;
  return routeVideoModelByMaterials({
    ...input,
    defaultWorkflowId,
    references: computeTrackReferences(db, input.projectId, input.trackId),
  });
}

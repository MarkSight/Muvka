/**
 * ComfyUI 工作流行 → 生成模型族标注：把内容寻址的工作流 id 归入产品意义上的「模型族」，
 * 供 `/api/comfy-files` 行级标注与资产清单工具条的族折叠消费（2026-10-09 族选档，
 * docs/designs/2026-10-09-资产清单图片模型选择.md D-006）。
 *
 * 边界：判定源是 `COMFYUI_LOCAL_WORKFLOW_IDS` 的钉住 id（与 `productionProfiles.ts` 同源），
 * 不解析工作流 JSON、不做能力断言；未登记 id 的个人自定义工作流返回 null，由调用方按
 * 「无族」逐个列出。已退役的 Config A 文生图单独标注 legacy：2026-10-06 起网关缺
 * `MiniMaxH3HybridLoader` 节点，新提交一律 400，不应再作为新任务的候选暴露。
 */
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";

/** studio 图片五档（t2i / ref1 / ref2 / compose1 / compose2）共同的族 id。 */
export const COMFY_IMAGE_FAMILY_STUDIO = "qwen-image-studio";
/** 已退役 Config A 文生图的族 id；选择器按它隐藏该工作流。 */
export const COMFY_IMAGE_FAMILY_LEGACY_CONFIG_A = "legacy-configa-image";

const STUDIO_IMAGE_FAMILY_IDS = new Set<string>([
  COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i,
  COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1,
  COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2,
  COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1,
  COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose2,
]);

/**
 * 一个工作流文件 id 的生成族；null 表示不属于任何已登记族。
 * 返回值是稳定协议字符串（进入 API 响应与客户端折叠逻辑），不做展示文案。
 */
export function comfyWorkflowGenerationFamily(fileId: string): string | null {
  if (STUDIO_IMAGE_FAMILY_IDS.has(fileId)) return COMFY_IMAGE_FAMILY_STUDIO;
  if (fileId === COMFYUI_LOCAL_WORKFLOW_IDS.image) return COMFY_IMAGE_FAMILY_LEGACY_CONFIG_A;
  return null;
}

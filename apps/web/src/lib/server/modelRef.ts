/**
 * `providerId::modelName` 模型引用的叶节点实现：不 import 任何 server 模块，解析类模块（如
 * `llm.ts`、`personalModels.ts`）可以共用它而不产生循环依赖。
 */
export const MODEL_REF_SEPARATOR = "::";

/** 拼出模型引用；`providerId` 与 `modelName` 都按原样拼。 */
export function encodeModelRef(providerId: string, modelName: string): string {
  return `${providerId}${MODEL_REF_SEPARATOR}${modelName}`;
}

/**
 * 拆开模型引用。
 *
 * 没有分隔符时整串当模型名（遗留数据只存模型名）；分隔符某一侧为空则该侧为 null，
 * 调用方必须把 null 当「未指定」而不是空串。
 */
export function parseModelRef(modelRef?: string | null): {
  providerId: string | null;
  modelName: string | null;
} {
  if (!modelRef) return { providerId: null, modelName: null };
  const index = modelRef.indexOf(MODEL_REF_SEPARATOR);
  if (index === -1) return { providerId: null, modelName: modelRef };
  return {
    providerId: modelRef.slice(0, index) || null,
    modelName: modelRef.slice(index + MODEL_REF_SEPARATOR.length) || null,
  };
}

/** 媒体模型按名称查能力，ComfyUI 派发另外使用绑定的工作流 ID。旧任务可省略 provider 前缀。 */
export function parseMediaModelRef(modelRef?: string | null): {
  providerId: string | null;
  modelName: string | null;
  workflowFileId?: string;
} {
  const ref = parseModelRef(modelRef);
  if (ref.providerId && ref.providerId !== "comfyui") return ref;
  const workflow = ref.modelName?.match(/^(comfyui-[a-z0-9-]+):(.+)$/u);
  if (!workflow?.[1]) return ref;
  return { providerId: "comfyui", modelName: workflow[1], workflowFileId: workflow[2] };
}

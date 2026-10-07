"use client";

/**
 * 画布检查器里的生成控制：给节点选图像/视频模型，并展示该模型的能力提示。
 *
 * 数据通道：模型选择是受控的（`model`/`authoringModel` 由调用方 `InfiniteCanvas.tsx` 持有，
 *   通过 `onModel`/`onAuthoringModel` 回写）；能力查询 key
 *   `["canvas-generation-capabilities", projectId, kind, nodeId, model]` 由本文件 owns，
 *   请求 `/api/projects/[projectId]/generation-capabilities`。
 * 边界：只负责选模型与提示，不提交生成；生成入口在检查器的生成按钮与调用方。
 * 状态：能力查询成功才显示语言/负向提示/参考强度行；失败只显示一行失败文案（无重试按钮）。
 * 响应式：不分档，随检查器面板宽度收缩。
 * 动画：无。
 */
import { ModelPicker } from "@/components/settings/ModelPicker";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import type { CanvasNodeKind } from "./canvasGraph";

/**
 * 解析模型引用：`providerId::modelName`；`comfyui-` 开头的裸名字整体作为 comfyui 的工作流 id。
 *
 * 返回 null 表示这句引用无法解析（含空串），调用方按「使用默认模型」处理；
 * 这里不校验 provider 是否存在，也不做兜底猜测。
 */
export function parseCanvasModel(ref: string | null) {
  if (!ref) return null;
  const split = ref.indexOf("::");
  if (split >= 0) return { providerId: ref.slice(0, split), modelName: ref.slice(split + 2) };
  if (ref.startsWith("comfyui-")) return { providerId: "comfyui", modelName: ref };
  return null;
}

/** `parseCanvasModel` 的逆运算：comfyui 只写工作流名，其他 provider 写 `providerId::modelName`。 */
export function canvasModelReference(value: { providerId: string; modelName: string }): string {
  return value.providerId === "comfyui"
    ? value.modelName
    : `${value.providerId}::${value.modelName}`;
}

/**
 * 渲染模型选择与能力提示；作者模型（写提示词用的文本模型）只在非视频轨节点上出现。
 */
export function CanvasGenerationControls({
  projectId,
  nodeKind,
  nodeId,
  model,
  onModel,
  authoringModel,
  onAuthoringModel,
}: {
  projectId: string;
  nodeKind: CanvasNodeKind;
  nodeId: string;
  /** 生成模型引用（`providerId::modelName` 或 comfyui 工作流名）；null = 用系统默认。 */
  model: string | null;
  onModel: (model: string | null) => void;
  /** 写提示词用的文本模型；null = 用默认。 */
  authoringModel: string | null;
  onAuthoringModel: (model: string | null) => void;
}) {
  const { t } = useI18n();
  // 能力接口用的是服务端种类名：视频轨与派生素材各有专门取值，其余沿用节点种类。
  const kind =
    nodeKind === "track" ? "video_track" : nodeKind === "derived" ? "derived_asset" : nodeKind;
  // model 进 query key：换模型必须重新拉一次能力，不能复用上一个模型的结论。
  const capabilities = useQuery({
    queryKey: ["canvas-generation-capabilities", projectId, kind, nodeId, model],
    queryFn: () =>
      api<{
        supportsNegativePrompt: boolean;
        promptLanguage: string;
        referenceStrengthSupported: boolean;
      }>(
        `/api/projects/${projectId}/generation-capabilities?${new URLSearchParams({ kind, id: nodeId, ...(model ? { modelRef: model } : {}) })}`,
      ),
  });
  return (
    <div className="space-y-2 rounded-xl border border-line bg-panel p-2">
      <div className="flex items-center justify-between text-12">
        <span>
          {nodeKind === "track" ? t.generateVideo : t.generateImage} · {t.canvasModel}
        </span>
        <button type="button" className="btn-ghost btn-xs" onClick={() => onModel(null)}>
          {t.canvasDefaultModel}
        </button>
      </div>
      <ModelPicker
        kind={nodeKind === "track" ? "video" : "image"}
        compact
        scope="owner"
        value={parseCanvasModel(model)}
        onChange={(value) => onModel(canvasModelReference(value))}
      />
      <p className="break-all text-10 text-fg-muted">{model ?? t.canvasDefaultModel}</p>
      {capabilities.data && (
        <p className="text-10 text-fg-subtle">
          {t.canvasPromptLanguage}: {capabilities.data.promptLanguage}
          {capabilities.data.supportsNegativePrompt && ` · ${t.canvasNegativeSupported}`}
          {capabilities.data.referenceStrengthSupported && ` · ${t.canvasReferenceSupported}`}
        </p>
      )}
      {capabilities.isError && <p className="text-10 text-status-danger-fg">{t.operationFailed}</p>}
      {nodeKind !== "track" && (
        <details>
          <summary className="cursor-pointer text-12 text-fg-muted">
            {t.canvasAuthoringModel}
          </summary>
          <ModelPicker
            kind="text"
            compact
            scope="owner"
            value={parseCanvasModel(authoringModel)}
            onChange={(value) => onAuthoringModel(canvasModelReference(value))}
          />
          <button type="button" className="btn-ghost btn-xs" onClick={() => onAuthoringModel(null)}>
            {t.canvasDefaultModel}
          </button>
        </details>
      )}
    </div>
  );
}

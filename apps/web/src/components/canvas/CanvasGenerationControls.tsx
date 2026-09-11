"use client";

import { ModelPicker } from "@/components/settings/ModelPicker";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import type { CanvasNodeKind } from "./canvasGraph";

export function parseCanvasModel(ref: string | null) {
  if (!ref) return null;
  const split = ref.indexOf("::");
  if (split >= 0) return { providerId: ref.slice(0, split), modelName: ref.slice(split + 2) };
  if (ref.startsWith("comfyui-")) return { providerId: "comfyui", modelName: ref };
  return null;
}

export function canvasModelReference(value: { providerId: string; modelName: string }): string {
  return value.providerId === "comfyui"
    ? value.modelName
    : `${value.providerId}::${value.modelName}`;
}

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
  model: string | null;
  onModel: (model: string | null) => void;
  authoringModel: string | null;
  onAuthoringModel: (model: string | null) => void;
}) {
  const { t } = useI18n();
  const kind =
    nodeKind === "track" ? "video_track" : nodeKind === "derived" ? "derived_asset" : nodeKind;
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
    <div className="space-y-2 rounded-lg border border-edge bg-surface p-2">
      <div className="flex items-center justify-between text-xs">
        <span>
          {nodeKind === "track" ? t.generateVideo : t.generateImage} · {t.canvasModel}
        </span>
        <button type="button" className="btn-ghost text-[10px]" onClick={() => onModel(null)}>
          {t.canvasDefaultModel}
        </button>
      </div>
      <ModelPicker
        kind={nodeKind === "track" ? "video" : "image"}
        compact
        value={parseCanvasModel(model)}
        onChange={(value) => onModel(canvasModelReference(value))}
      />
      <p className="break-all text-[10px] text-zinc-400">{model ?? t.canvasDefaultModel}</p>
      {capabilities.data && (
        <p className="text-[10px] text-zinc-500">
          {t.canvasPromptLanguage}: {capabilities.data.promptLanguage}
          {capabilities.data.supportsNegativePrompt && ` · ${t.canvasNegativeSupported}`}
          {capabilities.data.referenceStrengthSupported && ` · ${t.canvasReferenceSupported}`}
        </p>
      )}
      {capabilities.isError && <p className="text-[10px] text-red-400">{t.operationFailed}</p>}
      {nodeKind !== "track" && (
        <details>
          <summary className="cursor-pointer text-xs text-zinc-400">
            {t.canvasAuthoringModel}
          </summary>
          <ModelPicker
            kind="text"
            compact
            value={parseCanvasModel(authoringModel)}
            onChange={(value) => onAuthoringModel(canvasModelReference(value))}
          />
          <button
            type="button"
            className="btn-ghost text-[10px]"
            onClick={() => onAuthoringModel(null)}
          >
            {t.canvasDefaultModel}
          </button>
        </details>
      )}
    </div>
  );
}

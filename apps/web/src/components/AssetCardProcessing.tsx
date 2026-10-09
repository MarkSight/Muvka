"use client";

/**
 * 单张资产卡的提示词编辑与「生成 / 重新生成」动作条。
 *
 * 数据通道：PATCH `/api/projects/{projectId}/assets/{assetId}` 保存手改提示词、POST
 * `/api/projects/{projectId}/assets/generate` 派发任务（都在 `assetCardProcessingAction` 里）；
 * 可选 `model` prop 由调用方面板（制作页资产清单）传入显式图像模型 ref，与批量生成同源。
 * 成功后失效 `assets`、`episode-assets`、`tasks` 三个查询键——这三个键的 owner 是资产页与生产页，
 * 本组件只按约定触发失效，不改它们的取数方式。
 * 边界：卡片外壳与画框归资产页（`AdaptiveMediaRail`），任务进度与失败原因由页面轮询后经 props 传入。
 * 状态集合：查看态 / 编辑态（`editing`）、mutation 提交中（按钮转圈并禁用）、失败态显示失败块
 * （原因取 `asset.errorReason` 经 `failureMessage` 映射，并带「重试」）；没有自有 loading 骨架与空态。
 * 响应式：头部动作条 `flex-wrap`，窄屏换行不裁切。动画：仅按钮内的旋转图标（HTML 元素的
 * `animate-spin`）。
 */

import { MentionTextarea } from "@/components/MentionTextarea";
import {
  type AssetProcessingInput,
  assetFailureView,
  runAssetCardProcessing,
} from "@/components/assetCardProcessingAction";
import { api } from "@/lib/api";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { taskButtonState } from "@/lib/client/taskButtons";
import { failureMessage } from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2, Pencil, RefreshCw, X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";

interface ProcessableAsset {
  id: string;
  prompt: string;
  description?: string;
  /** 生成状态名；`failed` 时显示失败块（原因 + 重试），见 `assetFailureView`。 */
  generationState?: string;
  /** `null` 或缺失表示这张资产没失败过；非空时作为失败块里的原因，经 `failureMessage` 映射。 */
  errorReason?: string | null;
  /** 已采纳的生成图 / 结果媒体路径；非空时失败只作附加提示，见 `assetFailureView`。 */
  generatedImagePath?: string | null;
  filePath?: string | null;
}

/**
 * 资产卡的处理条：编辑提示词、按需要重新生成，或直接用现有提示词出图。
 *
 * 编辑草稿由本组件自己持有（`draft` 是内部 state，父组件不需要传受控值）：打开编辑时从 `asset.prompt`
 * 取初值，保存时点「保存并重新生成」一次提交——先 PATCH 手改的提示词，再派发生成
 * （`promptMode: "reuse"`，不重写用户刚输入的文本）。
 * 失败不回滚也不丢草稿：mutation 失败时保持编辑态，错误由全局 mutation `onError` 上报；只有成功才
 * 退出编辑态。非编辑态下 `asset.prompt` 变化（例如任务写回了新提示词）会回填草稿，编辑中不回填，
 * 避免覆盖用户正在输入的内容。
 * 并发生效于同一张卡：`active`（页面传入的任务在跑）或提交中都会禁用按钮，`taskButtonState` 统一
 * 给出标签与禁用态，因此同一资产同时只有一个处理动作在途。
 */
export function AssetCardProcessing({
  projectId,
  asset,
  active,
  model,
  headerLeading,
  headerMeta,
}: {
  projectId: string;
  asset: ProcessableAsset;
  active: boolean;
  /** 面板选中的显式图像模型 ref；缺省 / null 派发时不带 `model` 字段（服务端默认解析链）。 */
  model?: string | null;
  headerLeading: ReactNode;
  headerMeta: ReactNode;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(asset.prompt);

  useEffect(() => {
    // 只在非编辑态跟进外部提示词；编辑中不覆盖草稿。
    if (!editing) setDraft(asset.prompt);
  }, [asset.prompt, editing]);

  // 三个键分别对应资产页、剧集资产面板与任务列表；生成任务会同时改动它们。
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId] });
    invalidateTasksQuery(queryClient, projectId);
  };

  const process = useMutation({
    mutationFn: (input: AssetProcessingInput) =>
      runAssetCardProcessing(api, projectId, asset.id, input, model),
    onSuccess: invalidate,
  });

  const taskActive = active;
  const failure = assetFailureView(asset, taskActive);
  const regenerateState = taskButtonState({
    label: t.regenerate,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active: taskActive,
    submitting: process.isPending,
  });
  const generateState = taskButtonState({
    label: t.generateImage,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active: taskActive,
    submitting: process.isPending,
  });

  const startEdit = () => {
    setDraft(asset.prompt);
    setEditing(true);
  };

  const saveAndRegenerate = () => {
    process.mutate(
      { prompt: draft, promptMode: "reuse" },
      {
        onSuccess: () => setEditing(false),
      },
    );
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {headerLeading}
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {headerMeta}
          <button
            type="button"
            className="btn-ghost px-1.5 py-1 text-12"
            title={t.editPrompt}
            onClick={editing ? () => setEditing(false) : startEdit}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className="btn-ghost px-1.5 py-1 text-12"
            title={regenerateState.label}
            disabled={regenerateState.disabled}
            onClick={() => process.mutate({ promptMode: "regenerate" })}
          >
            {regenerateState.busy ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <RefreshCw size={13} />
            )}
          </button>
          <button
            type="button"
            className="btn-ghost px-2 py-1 text-12"
            title={generateState.label}
            disabled={generateState.disabled}
            onClick={() => process.mutate({ promptMode: "reuse" })}
          >
            {generateState.busy ? <Loader2 size={13} className="animate-spin" /> : "▶"}
          </button>
        </div>
      </div>

      {asset.description && (
        <p className="break-words result-content text-12">
          <span className="font-medium text-fg-muted">{t.assetDescriptionLabel}</span>
          {asset.description}
        </p>
      )}

      {editing ? (
        <div className="space-y-1">
          <MentionTextarea
            projectId={projectId}
            className="input min-h-16 w-full resize-y font-mono text-11"
            value={draft}
            onChange={setDraft}
            placeholder={t.prompt}
          />
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="btn flex items-center gap-1 px-2 py-1 text-12"
              disabled={regenerateState.disabled}
              onClick={saveAndRegenerate}
            >
              {regenerateState.busy ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Check size={12} />
              )}
              {regenerateState.label}
            </button>
            <button
              type="button"
              className="btn-ghost flex items-center gap-1 px-2 py-1 text-12"
              onClick={() => setEditing(false)}
            >
              <X size={12} />
              {t.cancel}
            </button>
          </div>
        </div>
      ) : (
        asset.prompt && (
          <details className="text-12 text-fg-subtle">
            <summary className="cursor-pointer">{t.assetPromptLabel}</summary>
            <p className="mt-2 max-h-36 overflow-y-auto whitespace-pre-wrap break-words">
              {asset.prompt}
            </p>
          </details>
        )
      )}

      {failure && (
        // 失败块：内联错误样式（§2.4 -soft 底 + -border + -fg 文字）；重试沿用「重新生成」口径，
        // 让提示词重写一次，因为失败多半来自提示词校验（如画幅词）而不是网络。
        // 已有采纳结果时降为警告档的附加提示（前缀「重新生成失败：」），不按整体失败呈现。
        <div
          role={failure.hasAdoptedResult ? "status" : "alert"}
          data-testid="asset-failure-block"
          data-additive={failure.hasAdoptedResult ? "true" : undefined}
          className={
            failure.hasAdoptedResult
              ? "flex flex-wrap items-center gap-2 rounded-lg border border-status-warning-border bg-status-warning-soft px-2 py-1 text-12 text-status-warning-fg"
              : "flex flex-wrap items-center gap-2 rounded-lg border border-status-danger-border bg-status-danger-soft px-2 py-1 text-12 text-status-danger-fg"
          }
        >
          <AlertTriangle size={12} aria-hidden="true" className="shrink-0" />
          <span className="min-w-0 flex-1 break-words">
            {failure.hasAdoptedResult ? t.assetRegenerationFailedPrefix : ""}
            {failure.reason ? failureMessage({ message: failure.reason }, t) : t.operationFailed}
          </span>
          <button
            type="button"
            className="btn-ghost shrink-0 px-2 py-0.5 text-12"
            disabled={regenerateState.disabled}
            onClick={() => process.mutate({ promptMode: "regenerate" })}
          >
            {regenerateState.busy ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <RefreshCw size={12} />
            )}
            {t.assetsRetryGeneration}
          </button>
        </div>
      )}
    </>
  );
}

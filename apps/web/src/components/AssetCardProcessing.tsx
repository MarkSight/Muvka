"use client";

/**
 * 单张资产卡的提示词编辑与「生成 / 重新生成」动作条。
 *
 * 数据通道：PATCH `/api/projects/{projectId}/assets/{assetId}` 保存手改提示词、POST
 * `/api/projects/{projectId}/assets/generate` 派发任务（都在 `assetCardProcessingAction` 里）；
 * 可选 `model` prop 由调用方面板（制作页资产清单）传入显式图像模型 ref，与批量生成同源。
 * 编辑态的独立提示词候选归 `AssetPromptRegenerator`，采用只回填草稿，保存与出图仍经原通道。
 * 成功后失效 `assets`、`episode-assets`、`tasks` 三个查询键——这三个键的 owner 是资产页与生产页，
 * 本组件只按约定触发失效，不改它们的取数方式。
 * 边界：卡片外壳与画框归资产页（`AdaptiveMediaRail`），任务进度由页面轮询后经 props 传入。
 * 生成失败的详情不在卡上呈现：失败态只剩状态 chip 与媒体失败遮罩，原因与重试在任务中心，
 * 卡头「重新生成」按钮就是重试入口（2026-10-09 生成失败详情收敛到任务中心 D-001）。
 * 例外是连续性准入的拒绝（`continuity_confirmation_required` / `continuity_blocked`）：准入没过就没建
 * 任何任务，任务中心里不会有它的详情，所以在卡上就地说明。准入要求确认时先弹确认框，用户确认后带
 * `confirmed: true` 重提一次并落确认记忆（2026-10-09 连贯性确认记忆与自动修复 D-02）。
 * 状态集合：查看态 / 编辑态（`editing`）、mutation 提交中（按钮转圈并禁用）；没有自有 loading 骨架与空态。
 * 响应式：头部动作条 `flex-wrap`，窄屏换行不裁切。动画：仅按钮内的旋转图标（HTML 元素的
 * `animate-spin`）。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { MentionTextarea } from "@/components/MentionTextarea";
import {
  type AssetProcessingInput,
  type AssetProcessingRequest,
  runAssetCardProcessing,
} from "@/components/assetCardProcessingAction";
import { AssetPromptRegenerator } from "@/components/assets/AssetPromptRegenerator";
import { requestJson } from "@/lib/api";
import {
  acknowledgeEpisodeContinuity,
  submitWithContinuityConfirmation,
} from "@/lib/client/continuityConfirm";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { taskButtonState } from "@/lib/client/taskButtons";
import {
  type TaskSubmissionFailure,
  failureMessage as failureMessageForLocale,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Pencil, RefreshCw, X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";

interface ProcessableAsset {
  id: string;
  prompt: string;
  description?: string;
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
  const { confirm, dialog } = useConfirm();
  const [editing, setEditing] = useState(false);
  const [promptBusy, setPromptBusy] = useState(false);
  const [draft, setDraft] = useState(asset.prompt);
  const [failureText, setFailureText] = useState<string | null>(null);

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

  /**
   * 卡片自己的请求口：读 409 体而不是让 `api()` 把它压成一个不点名的 code——连贯性确认要靠失败项里的
   * `details.episodeId` 定位要写确认记忆的分集。
   */
  const requestAssetGenerate: AssetProcessingRequest = async (path, options) => {
    const result = await requestJson<
      { failures?: TaskSubmissionFailure[] },
      { error?: string; failures?: TaskSubmissionFailure[] }
    >(path, options);
    if (result.ok) return { failures: result.data?.failures ?? [] };
    const { failure } = result;
    if (failure.status === 409 && failure.body?.failures?.length) {
      return { failures: failure.body.failures };
    }
    throw new Error(failure.body?.error ?? `request_failed_${failure.status}`);
  };

  const process = useMutation({
    mutationFn: ({ input, confirmed }: { input: AssetProcessingInput; confirmed: boolean }) =>
      runAssetCardProcessing(requestAssetGenerate, projectId, asset.id, input, model, confirmed),
    onSuccess: invalidate,
  });

  /**
   * 单卡生成的统一入口：准入要求连贯性确认时弹一次确认框，确认后带 `confirmed: true` 重提一次并落确认记忆。
   *
   * 重提会把「PATCH 提示词 → POST 派发」两步重跑一遍：409 意味着上一次没建任何任务，重跑同一个值是幂等的。
   * 返回 `submitFailed` 让「保存并重新生成」判断提示词有没有真的存下来。
   */
  const runProcess = async (input: AssetProcessingInput) => {
    let submitFailed = false;
    let submitError: string | null = null;
    const { failures } = await submitWithContinuityConfirmation(
      async (confirmed) => {
        try {
          const outcome = (await process.mutateAsync({ input, confirmed })) as {
            failures?: TaskSubmissionFailure[];
          };
          return outcome?.failures ?? [];
        } catch (error) {
          // 非准入类失败（PATCH 被拒、网络、未配模型）没有可确认的失败项，就地说明。
          submitFailed = true;
          submitError = taskSubmissionErrorMessage(error, t);
          return [];
        }
      },
      confirm,
      {
        dictionary: t,
        message: t.continuityConfirmBody,
        confirmLabel: t.continuityConfirmGenerate,
      },
      (episodeId) => void acknowledgeEpisodeContinuity(projectId, episodeId),
    );
    setFailureText(
      submitError ??
        (failures.length === 0
          ? null
          : failures.map((failure) => failureMessageForLocale(failure, t)).join("\n")),
    );
    return { failures, submitFailed };
  };

  const regenerateState = taskButtonState({
    label: t.regenerate,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active,
    submitting: process.isPending || promptBusy,
  });
  const generateState = taskButtonState({
    label: t.generateImage,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active,
    submitting: process.isPending || promptBusy,
  });

  const startEdit = () => {
    setDraft(asset.prompt);
    setEditing(true);
  };

  const saveAndRegenerate = async () => {
    const { submitFailed, failures } = await runProcess({ prompt: draft, promptMode: "reuse" });
    // 传输失败、准入拒绝或取消确认都保留草稿，只有成功派发才退出编辑。
    if (!submitFailed && failures.length === 0) setEditing(false);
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
            disabled={process.isPending || promptBusy}
            onClick={editing ? () => setEditing(false) : startEdit}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className="btn-ghost px-1.5 py-1 text-12"
            title={regenerateState.label}
            disabled={regenerateState.disabled}
            onClick={() =>
              void (editing ? saveAndRegenerate() : runProcess({ promptMode: "regenerate" }))
            }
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
            onClick={() =>
              void (editing ? saveAndRegenerate() : runProcess({ promptMode: "reuse" }))
            }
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

      {/* 准入拒绝与传输失败没有对应任务，任务中心里查不到，只能在这张卡上说明。 */}
      {failureText && (
        <p role="alert" className="break-words text-12 text-status-danger-fg">
          {failureText}
        </p>
      )}

      {editing ? (
        <div className="space-y-1">
          <AssetPromptRegenerator
            projectId={projectId}
            assetId={asset.id}
            hasPrompt={Boolean(asset.prompt.trim())}
            disabled={active || process.isPending}
            onApply={setDraft}
            onBusyChange={setPromptBusy}
          />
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
              onClick={() => void saveAndRegenerate()}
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
              disabled={process.isPending || promptBusy}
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

      {/* 连贯性确认弹框：`useConfirm` 的 dialog 必须在组件树里渲染一次才会出现。 */}
      {dialog}
    </>
  );
}

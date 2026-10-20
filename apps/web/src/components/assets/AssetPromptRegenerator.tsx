"use client";

/**
 * 资产卡的提示词候选入口：只调用统一生成服务，采用后回填编辑草稿。
 * 候选来自项目级 generationStream，任务终态由单任务查询补齐；失败不改原文。
 * 不保存提示词、不派图片任务，也不把图像模型当作文本模型使用。
 */
import { api } from "@/lib/api";
import { type GenerationStreamSlice, useGenerationStream } from "@/lib/client/generationStream";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

interface PromptRun {
  /** null 表示正在提交，尚未取得任务 id。 */
  taskId: string | null;
  /** 提交前的切片只用于排除上一轮残留候选。 */
  priorSlice: GenerationStreamSlice | null;
}

/** 生成候选与草稿回填分开，整个候选审阅期间与卡片出图互斥。 */
export function AssetPromptRegenerator({
  projectId,
  assetId,
  hasPrompt,
  disabled,
  onApply,
  onBusyChange,
}: {
  projectId: string;
  assetId: string;
  hasPrompt: boolean;
  disabled: boolean;
  onApply: (text: string) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const slice = useGenerationStream(`prompt_review:asset:${assetId}`);
  const [run, setRun] = useState<PromptRun | null>(null);
  const submit = useMutation({
    mutationFn: () =>
      api<{ taskId: string }>(`/api/projects/${projectId}/prompts/generate`, {
        method: "POST",
        json: {
          target: { kind: "asset", id: assetId },
          mode: hasPrompt ? "regenerate" : "generate",
          reviewMode: true,
        },
      }),
    onSuccess: ({ taskId }) => {
      setRun((current) => (current ? { ...current, taskId } : null));
      invalidateTasksQuery(queryClient, projectId);
    },
    onError: () => setRun(null),
  });
  const task = useQuery({
    queryKey: ["asset-prompt-review-task", projectId, run?.taskId],
    queryFn: () =>
      api<{ task: { state: string } }>(`/api/projects/${projectId}/tasks/${run?.taskId}`),
    enabled: Boolean(run?.taskId),
    retry: false,
    refetchInterval: (query) => {
      const state = query.state.data?.task.state;
      return !query.state.error && (!state || state === "pending" || state === "running")
        ? 1000
        : false;
    },
  });
  const state = task.data?.task.state;
  // 终态流会短暂保留；重写前的切片不能充当本次候选。
  const candidate = run && slice !== run.priorSlice && slice?.status === "done" ? slice.text : null;
  const failed = Boolean(
    run &&
      (task.isError ||
        state === "failed" ||
        state === "cancelled" ||
        (state === "succeeded" && !candidate?.trim())),
  );
  const ready = Boolean(run && !failed && state === "succeeded" && candidate?.trim());
  const busy = submit.isPending || Boolean(run && !failed);
  const error = submit.error
    ? taskSubmissionErrorMessage(submit.error, t)
    : failed
      ? t.operationFailed
      : null;

  useEffect(() => {
    onBusyChange(busy);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);

  const start = () => {
    setRun({ taskId: null, priorSlice: slice });
    submit.mutate();
  };

  return (
    <div className="space-y-2">
      <button
        type="button"
        className="btn-ghost whitespace-nowrap px-2 py-1 text-12"
        disabled={disabled || busy}
        onClick={start}
      >
        {busy && !ready ? t.generating : hasPrompt ? t.regeneratePrompt : t.generatePrompt}
      </button>
      {error && (
        <p role="alert" className="text-12 text-status-danger-fg">
          {error}
        </p>
      )}
      {ready && candidate && (
        <div className="space-y-2 rounded-lg border border-line bg-panel p-3">
          <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-12 text-fg">
            {candidate}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-ghost whitespace-nowrap px-2 py-1 text-12"
              disabled={disabled}
              onClick={() => {
                onApply(candidate);
                setRun(null);
              }}
            >
              {t.reviewAcceptAll}
            </button>
            <button
              type="button"
              className="btn-ghost whitespace-nowrap px-2 py-1 text-12"
              disabled={disabled}
              onClick={() => setRun(null)}
            >
              {t.reviewKeepAll}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

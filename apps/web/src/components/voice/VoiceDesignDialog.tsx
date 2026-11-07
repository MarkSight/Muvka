"use client";

/**
 * 音色设计对话框（D-404 / D-410）：描述 → 排队 `voice_design` 任务 → 候选出现在角色音色卡上试听。
 *
 * 数据通道：`/api/me/catalog?kind=tts`（可选模型）→ 本表单 → `POST voice-profiles/design`
 * （`{assetId, model, instructions?, candidateCount}`）→ 任务队列；候选由 worker 产出，不在对话框里等。
 * 规则：模型必须显式给出——只有一个可选模型时预选，多个时要求用户自己选，不套隐式默认层；
 * 描述留空由服务端按角色设定生成；候选数 1～4（默认 3）。模型是否支持设计模式由服务端校验，
 * 不支持时 `tts_mode_unsupported` 以白话显示在对话框里，对话框保持打开。
 * 状态：提交中禁用按钮；没有任何 TTS 模型时给去设置的提示并禁用提交。
 */
import { FormDialog } from "@/components/FormDialog";
import { openSettings } from "@/lib/client/openSettings";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import { ttsModelRef, useTtsModels } from "@/lib/client/voiceLibrary";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";

const DEFAULT_CANDIDATES = 3;
const CANDIDATE_OPTIONS = [1, 2, 3, 4] as const;

export function VoiceDesignDialog({
  projectId,
  asset,
  onClose,
}: {
  projectId: string;
  asset: { id: string; name: string };
  onClose: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const models = useTtsModels("design").data ?? [];
  const action = useServerAction();
  const [chosenModel, setChosenModel] = useState("");
  const [instructions, setInstructions] = useState("");
  const [count, setCount] = useState(DEFAULT_CANDIDATES);
  // 恰有一个模型时预选；多个时必须由用户自己选。
  const model = chosenModel || (models.length === 1 && models[0] ? ttsModelRef(models[0]) : "");

  async function submit() {
    const description = instructions.trim();
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/voice-profiles/design`, {
        method: "POST",
        json: {
          assetId: asset.id,
          model,
          ...(description ? { instructions: description } : {}),
          candidateCount: count,
        },
      }),
    );
    if (!done) return;
    invalidateTasksQuery(queryClient, projectId);
    onClose();
  }

  return (
    <FormDialog title={t.voiceDesignDialogTitle} onClose={onClose}>
      <p className="text-14 text-fg-muted">{asset.name}</p>
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.voiceModelLabel}
        <select
          className="input w-full"
          value={model}
          onChange={(event) => setChosenModel(event.target.value)}
        >
          <option value="">—</option>
          {models.map((entry) => (
            <option key={ttsModelRef(entry)} value={ttsModelRef(entry)}>
              {entry.name}
            </option>
          ))}
        </select>
      </label>
      {models.length === 0 && (
        <div className="flex items-center justify-between gap-2">
          <p className="text-12 text-status-warning-fg">{t.voiceModelNone}</p>
          <button
            type="button"
            className="btn btn-outline btn-xs shrink-0"
            onClick={() => openSettings("connections")}
          >
            {t.refineGoToSettings}
          </button>
        </div>
      )}
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.voiceDesignDescriptionLabel}
        <textarea
          className="input min-h-24 w-full resize-y text-14"
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
        />
      </label>
      <p className="text-12 text-fg-subtle">{t.voiceDesignDescriptionHint}</p>
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.voiceDesignCountLabel}
        <select
          className="input w-full"
          value={count}
          onChange={(event) => setCount(Number(event.target.value))}
        >
          {CANDIDATE_OPTIONS.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
      {action.failure && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {actionFailureText(action.failure, t)}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn btn-outline" onClick={onClose}>
          {t.cancel}
        </button>
        <button type="button" className="btn" disabled={!model || action.busy} onClick={submit}>
          {action.busy && <Loader2 size={12} className="animate-spin" />}
          {t.voiceDesignSubmit}
        </button>
      </div>
    </FormDialog>
  );
}

"use client";

/**
 * 上传声音样本对话框（D-409 / D-410）：文件 + 逐字转写 + 授权声明 → 排队 `voice_clone_prepare` 任务。
 *
 * 数据通道：`/api/me/catalog?kind=tts`（克隆模型）→ 本表单 → `POST voice-profiles/upload`（multipart：
 * `file / assetId / model / transcript / consentKind / speakerName?`）；预处理、质检与试听合成由 worker 完成，
 * 候选出现在角色音色卡上。
 * 授权（U-V3）：只允许本人声音或已获书面授权的真人声音；两项声明二选一，「已获授权」必须写说话人姓名；
 * 转写必须逐字给出（没有 ASR，无法自动转写）。缺任何一项，提交按钮禁用，并在旁边说明原因而不是静默灰掉。
 * 不做技术识别，靠对话框说明禁止上传影视、广播与他人公开作品中的人声。
 * 格式 / 大小 / 时长由服务端核验，失败码（`voice_sample_too_short` 等）以白话显示，对话框保持打开。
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

type ConsentKind = "own_voice" | "authorized_speaker";

export function VoiceUploadDialog({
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
  const models = useTtsModels("reference_clone").data ?? [];
  const action = useServerAction();
  const [file, setFile] = useState<File | null>(null);
  const [transcript, setTranscript] = useState("");
  const [consent, setConsent] = useState<ConsentKind | null>(null);
  const [speakerName, setSpeakerName] = useState("");
  const [chosenModel, setChosenModel] = useState("");
  const model = chosenModel || (models.length === 1 && models[0] ? ttsModelRef(models[0]) : "");

  const ready =
    file !== null &&
    transcript.trim() !== "" &&
    model !== "" &&
    consent !== null &&
    (consent !== "authorized_speaker" || speakerName.trim() !== "");

  async function submit() {
    if (!file || !consent) return;
    const form = new FormData();
    form.set("assetId", asset.id);
    form.set("model", model);
    form.set("file", file);
    form.set("transcript", transcript.trim());
    form.set("consentKind", consent);
    if (consent === "authorized_speaker") form.set("speakerName", speakerName.trim());
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/voice-profiles/upload`, {
        method: "POST",
        body: form,
      }),
    );
    if (!done) return;
    invalidateTasksQuery(queryClient, projectId);
    onClose();
  }

  return (
    <FormDialog title={t.voiceUploadDialogTitle} onClose={onClose}>
      <p className="text-14 text-fg-muted">{asset.name}</p>
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.voiceUploadFileLabel}
        <input
          className="input w-full"
          type="file"
          accept="audio/wav,audio/mpeg,audio/mp4,audio/x-m4a,.wav,.mp3,.m4a"
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
      </label>
      <p className="text-12 text-fg-subtle">{t.voiceUploadLimits}</p>
      <label className="block space-y-1 text-13 text-fg-muted">
        {t.voiceUploadTranscriptLabel}
        <textarea
          className="input min-h-24 w-full resize-y text-14"
          value={transcript}
          onChange={(event) => setTranscript(event.target.value)}
        />
      </label>
      <p className="text-12 text-fg-subtle">{t.voiceUploadTranscriptHint}</p>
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
      <fieldset className="space-y-1">
        <label className="flex items-center gap-2 text-13 text-fg">
          <input
            type="radio"
            name="voice-consent"
            checked={consent === "own_voice"}
            onChange={() => setConsent("own_voice")}
          />
          {t.voiceConsentOwn}
        </label>
        <label className="flex items-center gap-2 text-13 text-fg">
          <input
            type="radio"
            name="voice-consent"
            checked={consent === "authorized_speaker"}
            onChange={() => setConsent("authorized_speaker")}
          />
          {t.voiceConsentAuthorized}
        </label>
        {consent === null && <p className="text-12 text-fg-subtle">{t.voiceConsentRequired}</p>}
      </fieldset>
      {consent === "authorized_speaker" && (
        <label className="block space-y-1 text-13 text-fg-muted">
          {t.voiceUploadSpeakerLabel}
          <input
            className="input w-full"
            value={speakerName}
            onChange={(event) => setSpeakerName(event.target.value)}
          />
        </label>
      )}
      <p className="text-12 text-fg-subtle">{t.voiceUploadNotice}</p>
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
        <button type="button" className="btn" disabled={!ready || action.busy} onClick={submit}>
          {action.busy && <Loader2 size={12} className="animate-spin" />}
          {t.voiceUploadSubmit}
        </button>
      </div>
    </FormDialog>
  );
}

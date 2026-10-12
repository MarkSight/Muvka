"use client";

/**
 * 角色音色卡（D-410）：当前音色与绑定状态、试听、待选候选的选定，以及设计 / 上传 / 从音色库选 / 锁定 / 解绑入口。
 *
 * 数据通道：`useVoiceProfiles`（音色库 + 任务队列，音色任务在跑时自动轮询）→ 本组件；写操作经
 * `submitAction` 调 `PUT assets/:id/voice`（bind / unbind / lock / unlock）与
 * `POST voice-profiles/:id/confirm-anchor`，成功后失效音色库查询。
 * 状态（互斥，按此优先级）：生成中（设计 / 克隆准备 / 自动匹配有任务在跑）> 已锁定 > 已绑定 > 失败（最新音色任务失败）> 未绑定。
 * 规则落点：唯一、锁定、就绪判定都在服务端 owner，这里只按状态决定按钮——锁定后不给换绑入口、生成中不重复提交。
 * 解绑 / 解锁会让该角色已合成的台词过期，所以先弹确认框说明影响。
 * 音色用尽（`voice_no_unique_voice`）与性别未知（`voice_gender_unknown`）的失败以白话呈现，设计与上传入口保持可用，
 * 这就是设计稿要求的引导。
 * 响应式：按钮行可换行，播放器占满容器宽度；Dark / Light 只用登记的语义 token（`border-line`、`bg-chip`、`status-*`）。
 */
import { useConfirm } from "@/components/ConfirmDialog";
import { CHIP_TONE_CLASSES, type ChipTone } from "@/components/chipTone";
import { diagnosticReasonText } from "@/lib/client/diagnosticCodeText";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import {
  type VoiceProfileView,
  boundProfileOf,
  canConfirmDraft,
  candidateFailureText,
  draftsForCharacter,
  latestVoiceTaskFailure,
  useVoiceProfiles,
  voiceProfilesQueryKey,
  voiceTaskActive,
} from "@/lib/client/voiceLibrary";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { AuditionPlayer } from "./AuditionPlayer";
import { VoiceDesignDialog } from "./VoiceDesignDialog";
import { VoicePickerDialog } from "./VoicePickerDialog";
import { VoiceUploadDialog } from "./VoiceUploadDialog";

type VoiceCardState = "generating" | "locked" | "bound" | "failed" | "unbound";

const STATE_TONE: Record<VoiceCardState, ChipTone> = {
  generating: "running",
  locked: "success",
  bound: "neutral",
  failed: "danger",
  unbound: "neutral",
};

export function CharacterVoiceCard({
  projectId,
  asset,
}: {
  projectId: string;
  asset: { id: string; name: string };
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const library = useVoiceProfiles(projectId);
  const action = useServerAction();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [open, setOpen] = useState<"design" | "upload" | "pick" | null>(null);

  const profiles = library.data?.profiles ?? [];
  const bound = boundProfileOf(profiles, asset.id);
  const drafts = draftsForCharacter(profiles, asset.id);
  const generating = voiceTaskActive(library.tasks, asset.id);
  const taskFailure = latestVoiceTaskFailure(library.tasks, asset.id);
  const locked = bound?.locked ?? false;
  const state: VoiceCardState = generating
    ? "generating"
    : locked
      ? "locked"
      : bound
        ? "bound"
        : taskFailure !== null
          ? "failed"
          : "unbound";
  const stateLabel: Record<VoiceCardState, string> = {
    generating: t.voiceStatusGenerating,
    locked: t.voiceStatusLocked,
    bound: t.voiceStatusBound,
    failed: t.voiceStatusFailed,
    unbound: t.voiceStatusUnbound,
  };
  // 锁定后不能换绑，生成中不重复提交；两种情况下三个"拿到音色"的入口都禁用。
  const entriesDisabled = generating || locked || action.busy;

  function refresh() {
    queryClient.invalidateQueries({ queryKey: voiceProfilesQueryKey(projectId) });
    invalidateTasksQuery(queryClient, projectId);
  }

  async function bindingAction(body: { action: "lock" | "unlock" | "unbind" }) {
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/assets/${asset.id}/voice`, {
        method: "PUT",
        json: body,
      }),
    );
    if (done) refresh();
  }

  async function confirmThenRun(body: { action: "unlock" | "unbind" }) {
    const label = body.action === "unlock" ? t.voiceUnlock : t.voiceUnbind;
    const ok = await confirm({
      title: label,
      message: t.voiceChangeWarning,
      confirmLabel: label,
      destructive: true,
    });
    if (ok) await bindingAction(body);
  }

  async function useCandidate(profile: VoiceProfileView) {
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/voice-profiles/${profile.id}/confirm-anchor`, {
        method: "POST",
        json: {
          assetId: asset.id,
          retireSiblingIds: drafts.filter((draft) => draft.id !== profile.id).map((d) => d.id),
        },
      }),
    );
    if (done) refresh();
  }

  const sourceLabel = (profile: VoiceProfileView) =>
    profile.sourceKind === "preset"
      ? t.voiceSourcePreset
      : profile.sourceKind === "designed"
        ? t.voiceSourceDesigned
        : t.voiceSourceUploaded;

  return (
    <section
      className="space-y-2 rounded-lg border border-line p-3"
      aria-label={t.voiceSectionTitle}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-13 font-medium text-fg-heading">{t.voiceSectionTitle}</h4>
        <span className={`chip ${CHIP_TONE_CLASSES[STATE_TONE[state]]}`}>
          {state === "generating" && <Loader2 size={12} className="mr-1 inline animate-spin" />}
          {stateLabel[state]}
        </span>
      </div>

      {bound ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-13">
            <span className="font-medium text-fg">{bound.name}</span>
            <span className="chip bg-chip text-fg-subtle">{sourceLabel(bound)}</span>
          </div>
          <AuditionPlayer projectId={projectId} path={bound.anchorPath} label={bound.name} />
        </div>
      ) : (
        <p className="text-12 text-fg-subtle">{t.voiceUnassigned}</p>
      )}

      {taskFailure !== null && !generating && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {diagnosticReasonText(taskFailure, t, { locale })}
        </p>
      )}
      {action.failure && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {actionFailureText(action.failure, t)}
        </p>
      )}

      {drafts.length > 0 && (
        <div className="space-y-2">
          <h5 className="text-12 font-medium text-fg-muted">{t.voiceCandidatesTitle}</h5>
          {drafts.map((draft) => (
            <div key={draft.id} className="space-y-1 rounded-lg bg-chip p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-13 text-fg">
                  {draft.name}
                  <span className="chip bg-raised text-fg-subtle">{sourceLabel(draft)}</span>
                </span>
                {canConfirmDraft(draft) && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={locked || action.busy}
                    onClick={() => useCandidate(draft)}
                  >
                    {t.voiceUseThis}
                  </button>
                )}
              </div>
              {draft.candidates.map((candidate) =>
                candidate.state === "failed" ? (
                  <p key={candidate.id} className="text-12 text-status-danger-fg">
                    {interpolateMessage(t.voiceCandidateRejected, {
                      reason: candidateFailureText(candidate.errorReason, t, locale),
                    })}
                  </p>
                ) : (
                  <AuditionPlayer
                    key={candidate.id}
                    projectId={projectId}
                    path={candidate.filePath}
                    label={draft.name}
                  />
                ),
              )}
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-outline btn-xs"
          disabled={entriesDisabled}
          onClick={() => setOpen("design")}
        >
          {t.voiceDesignAction}
        </button>
        <button
          type="button"
          className="btn btn-outline btn-xs"
          disabled={entriesDisabled}
          onClick={() => setOpen("upload")}
        >
          {t.voiceUploadAction}
        </button>
        <button
          type="button"
          className="btn btn-outline btn-xs"
          disabled={entriesDisabled}
          onClick={() => setOpen("pick")}
        >
          {t.voicePickAction}
        </button>
        {bound && !locked && (
          <>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={generating || action.busy}
              onClick={() => bindingAction({ action: "lock" })}
            >
              {t.voiceLock}
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={generating || action.busy}
              onClick={() => confirmThenRun({ action: "unbind" })}
            >
              {t.voiceUnbind}
            </button>
          </>
        )}
        {bound && locked && (
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={generating || action.busy}
            onClick={() => confirmThenRun({ action: "unlock" })}
          >
            {t.voiceUnlock}
          </button>
        )}
      </div>

      {open === "design" && (
        <VoiceDesignDialog projectId={projectId} asset={asset} onClose={() => setOpen(null)} />
      )}
      {open === "upload" && (
        <VoiceUploadDialog projectId={projectId} asset={asset} onClose={() => setOpen(null)} />
      )}
      {open === "pick" && (
        <VoicePickerDialog projectId={projectId} asset={asset} onClose={() => setOpen(null)} />
      )}
      {confirmDialog}
    </section>
  );
}

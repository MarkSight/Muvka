"use client";

/**
 * 从音色库选用对话框（D-410）：列出本项目已就绪的音色，选一条绑定到当前角色。
 *
 * 数据通道：`useVoiceProfiles`（音色库）→ 本列表 → `PUT assets/:id/voice {action: "bind", profileId}`。
 * 规则：只列 `ready` 的音色；已被其他角色或旁白占用的显示原因并禁用选用（唯一性由服务端兜底，
 * 并发冲突时 `voice_profile_in_use` 以白话显示）；草稿与已停用的音色不出现。
 * 状态：没有可选音色时引导去设计或上传。
 */
import { FormDialog } from "@/components/FormDialog";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import {
  type VoiceProfileView,
  useVoiceProfiles,
  voiceProfilesQueryKey,
} from "@/lib/client/voiceLibrary";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { AuditionPlayer } from "./AuditionPlayer";

export function VoicePickerDialog({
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
  const library = useVoiceProfiles(projectId);
  const action = useServerAction();
  const ready = (library.data?.profiles ?? []).filter(
    (profile) => profile.state === "ready" && profile.boundAssetId !== asset.id,
  );
  const occupant = (profile: VoiceProfileView) =>
    profile.isNarrator ? t.voiceNarrator : profile.boundAssetId ? t.voicePickerInUse : null;
  const usable = ready.filter((profile) => occupant(profile) === null);

  async function bind(profile: VoiceProfileView) {
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/assets/${asset.id}/voice`, {
        method: "PUT",
        json: { action: "bind", profileId: profile.id },
      }),
    );
    if (!done) return;
    queryClient.invalidateQueries({ queryKey: voiceProfilesQueryKey(projectId) });
    onClose();
  }

  return (
    <FormDialog title={t.voicePickerTitle} onClose={onClose}>
      <p className="text-14 text-fg-muted">{asset.name}</p>
      {usable.length === 0 && <p className="text-13 text-fg-subtle">{t.voicePickerEmpty}</p>}
      <ul className="space-y-2">
        {ready.map((profile) => {
          const blocked = occupant(profile);
          return (
            <li key={profile.id} className="space-y-1 rounded-lg border border-line p-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-13">
                <span className="font-medium text-fg">{profile.name}</span>
                {blocked ? (
                  <span className="chip bg-chip text-fg-subtle">{blocked}</span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={action.busy}
                    onClick={() => bind(profile)}
                  >
                    {t.voiceUseThis}
                  </button>
                )}
              </div>
              <AuditionPlayer
                projectId={projectId}
                path={profile.anchorPath}
                label={profile.name}
              />
            </li>
          );
        })}
      </ul>
      {action.failure && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {actionFailureText(action.failure, t)}
        </p>
      )}
      <div className="flex justify-end">
        <button type="button" className="btn btn-outline" onClick={onClose}>
          {t.cancel}
        </button>
      </div>
    </FormDialog>
  );
}

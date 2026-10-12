"use client";

/**
 * 旁白音色设置（D-407 / D-410）：给整个项目指定一条旁白音色，或清空。
 *
 * 数据通道：`useVoiceProfiles`（音色库 + 当前旁白）→ 本选择器 → `PUT narrator-voice {voiceProfileId | null}`。
 * 规则：只列已就绪、且没有绑给任何角色的音色（旁白与角色音色互斥，服务端同样校验，冲突时
 * `voice_profile_in_use` 以白话显示）；未设置时旁白句合成会失败而不是回退到别的音色，所以这里明确提示。
 */
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import { useVoiceProfiles, voiceProfilesQueryKey } from "@/lib/client/voiceLibrary";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { AuditionPlayer } from "./AuditionPlayer";

export function NarratorVoiceSetting({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const library = useVoiceProfiles(projectId);
  const action = useServerAction();
  const profiles = library.data?.profiles ?? [];
  const narratorId = library.data?.narratorVoiceProfileId ?? null;
  const narrator = profiles.find((profile) => profile.id === narratorId) ?? null;
  const options = profiles.filter(
    (profile) => profile.state === "ready" && (profile.isNarrator || profile.boundAssetId === null),
  );

  async function setNarrator(voiceProfileId: string | null) {
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/narrator-voice`, {
        method: "PUT",
        json: { voiceProfileId },
      }),
    );
    if (done) queryClient.invalidateQueries({ queryKey: voiceProfilesQueryKey(projectId) });
  }

  return (
    <section className="space-y-2 rounded-lg border border-line p-3">
      <label className="block space-y-1">
        <span className="text-13 font-medium text-fg-heading">{t.voiceNarrator}</span>
        <select
          className="input w-full"
          value={narratorId ?? ""}
          disabled={action.busy}
          onChange={(event) => setNarrator(event.target.value || null)}
        >
          <option value="">—</option>
          {options.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
        </select>
      </label>
      <p className="text-12 text-fg-subtle">{t.voiceNarratorHint}</p>
      {narrator ? (
        <div className="space-y-1">
          <AuditionPlayer projectId={projectId} path={narrator.anchorPath} label={narrator.name} />
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={action.busy}
            onClick={() => setNarrator(null)}
          >
            {t.voiceNarratorClear}
          </button>
        </div>
      ) : (
        // 加载完成之前不说「未设置」，免得已设置的项目先闪一句错误提示。
        !library.isLoading && (
          <p className="text-12 text-status-warning-fg">{t.voiceNarratorNotSet}</p>
        )
      )}
      {action.failure && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {actionFailureText(action.failure, t)}
        </p>
      )}
    </section>
  );
}

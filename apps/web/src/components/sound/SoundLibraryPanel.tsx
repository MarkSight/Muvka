"use client";

/**
 * 项目音效库（D-422，§11A 按项目独立）：条目表、内置配方的安装状态、上传入口与删除。
 *
 * 数据通道：`useSoundLibrary`（`GET sound-library?state=active`）→ 本组件；上传走 `SoundUploadDialog`，
 * 删除走 `DELETE sound-library/:entryId`（软删除：停用后不再被新混音选中，已冻结的交付不受影响）。
 * 呈现：每行有来源 / 授权 / 听审 / 校验 chip；CC BY 条目显示署名；试听走受控媒体路由。
 * 内置配方：这里只显示各配方「已安装 / 未安装」，渲染入库的入口由后端另行提供，本组件不放安装按钮。
 * 听审：`unreviewed` 只是尚未听审，技术合格不等于听感合格——chip 如实标出，不假装通过。
 * 响应式：表格在窄屏横向滚动（不撑破页面）；Dark / Light 只用登记的语义 token。
 */
import { useConfirm } from "@/components/ConfirmDialog";
import { CHIP_TONE_CLASSES, type ChipTone } from "@/components/chipTone";
import { AuditionPlayer } from "@/components/voice/AuditionPlayer";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import {
  type SoundEntryView,
  formatSoundDuration,
  soundCategoryLabel,
  soundEntryTitle,
  soundLibraryQueryKey,
  useSoundLibrary,
} from "@/lib/client/soundLibrary";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { dictLookup } from "@/lib/i18n/lookup";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { SoundInstallButton } from "./SoundInstallButton";
import { SoundUploadDialog } from "./SoundUploadDialog";

const SOURCE_KEY: Record<SoundEntryView["source"], keyof Dict> = {
  procedural: "soundSourceProcedural",
  user_recorded: "soundSourceUserRecorded",
  licensed_upload: "soundSourceLicensed",
  local_model: "soundSourceLocalModel",
};

const LICENSE_KEY: Record<SoundEntryView["license"]["kind"], keyof Dict> = {
  own: "soundLicenseOwn",
  cc0: "soundLicenseCc0",
  cc_by: "soundLicenseCcBy",
  commercial_license: "soundLicenseCommercial",
};

const REVIEW: Record<SoundEntryView["listeningReview"], { key: keyof Dict; tone: ChipTone }> = {
  unreviewed: { key: "soundReviewPending", tone: "neutral" },
  approved: { key: "soundReviewApproved", tone: "success" },
  rejected: { key: "soundReviewRejected", tone: "danger" },
};

export function SoundLibraryPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const library = useSoundLibrary(projectId);
  const action = useServerAction();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [uploading, setUploading] = useState(false);
  const entries = library.data?.entries ?? [];
  const recipes = library.data?.recipes ?? [];
  const installedCount = recipes.filter((recipe) => recipe.installed).length;

  async function remove(entry: SoundEntryView) {
    const ok = await confirm({
      title: soundEntryTitle(entry, t),
      message: t.soundDeleteConfirm,
      confirmLabel: t.soundDelete,
      destructive: true,
    });
    if (!ok) return;
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/sound-library/${entry.id}`, { method: "DELETE" }),
    );
    if (done) queryClient.invalidateQueries({ queryKey: soundLibraryQueryKey(projectId) });
  }

  return (
    <section className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-18 font-medium text-fg-heading">{t.soundLibraryTitle}</h2>
          <p className="text-14 text-fg-muted">{t.soundLibraryIntro}</p>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <SoundInstallButton projectId={projectId} />
          <button type="button" className="btn" onClick={() => setUploading(true)}>
            {t.soundUploadAction}
          </button>
        </div>
      </header>

      {action.failure && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {actionFailureText(action.failure, t)}
        </p>
      )}

      {recipes.length > 0 && (
        <details className="panel result-surface p-3">
          <summary className="cursor-pointer text-13 font-medium text-fg-heading">
            {t.soundRecipesTitle} · {installedCount}/{recipes.length}
          </summary>
          <p className="py-2 text-12 text-fg-subtle">{t.soundRecipesHint}</p>
          <ul className="grid gap-1 sm:grid-cols-2">
            {recipes.map((recipe) => (
              <li
                key={`${recipe.id}@${recipe.version}`}
                className="flex items-center justify-between gap-2 text-13"
              >
                <span className="min-w-0 truncate text-fg">
                  {dictLookup(t, recipe.titleKey) ?? soundCategoryLabel(recipe.category, t)}
                </span>
                <span
                  className={`chip shrink-0 ${CHIP_TONE_CLASSES[recipe.installed ? "success" : "neutral"]}`}
                >
                  {recipe.installed ? t.soundRecipeInstalled : t.soundRecipeNotInstalled}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="space-y-2">
        <h3 className="text-14 font-medium text-fg-heading">{t.soundEntriesTitle}</h3>
        {library.isLoading ? (
          <p className="text-13 text-fg-subtle">{t.loading}</p>
        ) : entries.length === 0 ? (
          <p className="text-13 text-fg-subtle">{t.soundEmpty}</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-line">
            <table className="w-full min-w-[720px] text-13">
              <thead>
                <tr className="text-left text-12 font-medium text-fg-muted">
                  <th className="px-3 py-2">{t.soundColName}</th>
                  <th className="px-3 py-2">{t.soundColCategory}</th>
                  <th className="px-3 py-2">{t.soundColLength}</th>
                  <th className="px-3 py-2">{t.soundColSource}</th>
                  <th className="px-3 py-2">{t.soundColLicense}</th>
                  <th className="px-3 py-2">{t.soundColReview}</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => {
                  const title = soundEntryTitle(entry, t);
                  const review = REVIEW[entry.listeningReview];
                  return (
                    <tr key={entry.id} className="border-t border-line align-top">
                      <td className="min-w-0 space-y-1 px-3 py-2">
                        <div className="font-medium text-fg">{title}</div>
                        {entry.license.kind === "cc_by" && entry.license.attribution && (
                          <div className="text-12 text-fg-subtle">
                            {interpolateMessage(t.soundAttributionLine, {
                              name: entry.license.attribution,
                            })}
                          </div>
                        )}
                        <AuditionPlayer
                          projectId={projectId}
                          path={entry.mediaPath}
                          label={title}
                        />
                      </td>
                      <td className="px-3 py-2 text-fg-muted">
                        {soundCategoryLabel(entry.category, t)}
                      </td>
                      <td className="px-3 py-2 text-fg-muted">
                        {formatSoundDuration(entry.durationMs)}
                      </td>
                      <td className="px-3 py-2">
                        <span className="chip bg-chip text-fg-subtle">
                          {t[SOURCE_KEY[entry.source]]}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        <span className="chip bg-chip text-fg-subtle">
                          {t[LICENSE_KEY[entry.license.kind]]}
                        </span>
                      </td>
                      <td className="space-y-1 px-3 py-2">
                        <span className={`chip ${CHIP_TONE_CLASSES[review.tone]}`}>
                          {t[review.key]}
                        </span>
                        {entry.qaState === "failed" && (
                          <span className={`chip ml-1 ${CHIP_TONE_CLASSES.danger}`}>
                            {t.soundQaFailedChip}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          className="btn-ghost btn-xs text-status-danger-fg"
                          disabled={action.busy}
                          onClick={() => remove(entry)}
                        >
                          {t.soundDelete}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {uploading && <SoundUploadDialog projectId={projectId} onClose={() => setUploading(false)} />}
      {confirmDialog}
    </section>
  );
}

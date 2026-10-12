"use client";

/**
 * 制作页音轨面板（D-422）：场景「换一张床」、本集「换一首 / 不要配乐」，以及回到自动挑选。
 *
 * 数据通道：`useSoundLibrary`（条目 + 项目级选择）→ 本面板 → `PUT sound-choices`
 * （`set` 选定 / `off` 关闭配乐 / `clear` 回自动）→ 失效素材库查询。选择只是覆盖写，没有选择就是自动挑选。
 * 规则：场景环境声是混音的下限，只能换、不能关（不渲染关闭入口，服务端同样拒绝 `scene_bed_cannot_be_disabled`）；
 * 配乐可以显式关闭，关闭状态单独标出。已有选择的场景只列同类别的床，保持「一个类别一行覆盖」的语义。
 * 场景键：见 `soundLibrary.sceneKeyOf`；调用方传分镜场景文本，这里去重归一。
 * 状态：没有场景给空状态；该层没有可用条目时说明而不是给空下拉。
 */
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import {
  type SoundChoiceView,
  type SoundEntryView,
  sceneKeyOf,
  soundCategoryLabel,
  soundEntryTitle,
  soundLibraryQueryKey,
  useSoundLibrary,
} from "@/lib/client/soundLibrary";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { SoundInstallButton } from "./SoundInstallButton";

export function SoundChoicesPanel({
  projectId,
  episodeId,
  scenes,
}: {
  projectId: string;
  episodeId: string;
  /** 本集分镜的场景文本（可重复，面板内去重）。 */
  scenes: readonly string[];
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const library = useSoundLibrary(projectId);
  const action = useServerAction();
  const entries = library.data?.entries ?? [];
  const choices = library.data?.choices ?? [];
  const beds = entries.filter((entry) => entry.layer === "ambient" && entry.qaState === "passed");
  const tracks = entries.filter((entry) => entry.layer === "music" && entry.qaState === "passed");
  const sceneKeys = [...new Set(scenes.map(sceneKeyOf).filter((key) => key !== ""))];
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const musicChoice = choices.find(
    (choice) => choice.targetKind === "episode_music" && choice.targetKey === episodeId,
  );

  async function send(body: Record<string, unknown>) {
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/sound-choices`, { method: "PUT", json: body }),
    );
    if (done) queryClient.invalidateQueries({ queryKey: soundLibraryQueryKey(projectId) });
  }

  const optionLabel = (entry: SoundEntryView) =>
    `${soundEntryTitle(entry, t)} · ${soundCategoryLabel(entry.category, t)}`;

  function sceneRow(key: string) {
    const choice: SoundChoiceView | undefined = choices.find(
      (candidate) => candidate.targetKind === "scene_bed" && candidate.targetKey === key,
    );
    const current = choice?.entryId ? entryById.get(choice.entryId) : undefined;
    const pool = choice ? beds.filter((entry) => entry.category === choice.category) : beds;
    return (
      <li key={key} className="space-y-1 rounded-lg border border-line p-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-13">
          <span className="min-w-0 font-medium text-fg">{key}</span>
          <span className="text-12 text-fg-subtle">
            {current ? soundEntryTitle(current, t) : t.soundChoiceAuto}
          </span>
        </div>
        {pool.length === 0 ? (
          <p className="text-12 text-fg-subtle">{t.soundChoiceNoEntries}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="input min-w-0 flex-1"
              aria-label={t.soundChoiceChange}
              value={choice?.entryId ?? ""}
              disabled={action.busy}
              onChange={(event) => {
                const entry = entryById.get(event.target.value);
                if (!entry) return;
                send({
                  action: "set",
                  targetKind: "scene_bed",
                  targetKey: key,
                  category: entry.category,
                  entryId: entry.id,
                });
              }}
            >
              <option value="">—</option>
              {pool.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {optionLabel(entry)}
                </option>
              ))}
            </select>
            {choice && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                disabled={action.busy}
                onClick={() =>
                  send({
                    action: "clear",
                    targetKind: "scene_bed",
                    targetKey: key,
                    category: choice.category,
                  })
                }
              >
                {t.soundChoiceUseAuto}
              </button>
            )}
          </div>
        )}
      </li>
    );
  }

  if (library.isLoading) {
    return (
      <section className="panel result-surface space-y-3 p-4">
        <h3 className="text-14 font-medium text-fg-heading">{t.soundChoicesTitle}</h3>
        <p className="text-13 text-fg-subtle">{t.loading}</p>
      </section>
    );
  }

  return (
    <section className="panel result-surface space-y-3 p-4">
      <h3 className="text-14 font-medium text-fg-heading">{t.soundChoicesTitle}</h3>

      {beds.length === 0 && tracks.length === 0 && <SoundInstallButton projectId={projectId} />}

      <div className="space-y-2">
        <h4 className="text-13 font-medium text-fg">{t.soundChoicesScenes}</h4>
        {sceneKeys.length === 0 ? (
          <p className="text-13 text-fg-subtle">{t.soundChoicesNoScenes}</p>
        ) : (
          <>
            <p className="text-12 text-fg-subtle">{t.soundChoiceBedRequired}</p>
            <ul className="space-y-2">{sceneKeys.map(sceneRow)}</ul>
          </>
        )}
      </div>

      <div className="space-y-2">
        <h4 className="text-13 font-medium text-fg">{t.soundChoicesMusic}</h4>
        <p className="text-12 text-fg-subtle">
          {musicChoice?.disabled
            ? t.soundChoiceMusicIsOff
            : musicChoice?.entryId && entryById.get(musicChoice.entryId)
              ? soundEntryTitle(entryById.get(musicChoice.entryId) as SoundEntryView, t)
              : t.soundChoiceAuto}
        </p>
        {tracks.length === 0 ? (
          <p className="text-12 text-fg-subtle">{t.soundChoiceNoEntries}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="input min-w-0 flex-1"
              aria-label={`${t.soundChoicesMusic} · ${t.soundChoiceChange}`}
              value={musicChoice?.entryId ?? ""}
              disabled={action.busy}
              onChange={(event) => {
                if (!event.target.value) return;
                send({
                  action: "set",
                  targetKind: "episode_music",
                  targetKey: episodeId,
                  entryId: event.target.value,
                });
              }}
            >
              <option value="">—</option>
              {tracks.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {optionLabel(entry)}
                </option>
              ))}
            </select>
            {!musicChoice?.disabled && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                disabled={action.busy}
                onClick={() =>
                  send({ action: "off", targetKind: "episode_music", targetKey: episodeId })
                }
              >
                {t.soundChoiceMusicOff}
              </button>
            )}
            {musicChoice && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                disabled={action.busy}
                onClick={() =>
                  send({ action: "clear", targetKind: "episode_music", targetKey: episodeId })
                }
              >
                {t.soundChoiceUseAuto}
              </button>
            )}
          </div>
        )}
      </div>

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

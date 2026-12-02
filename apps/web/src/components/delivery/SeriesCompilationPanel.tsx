"use client";

/**
 * 「全片合集」面板（D-510 / D-513）：每个画幅一个合集——成员列表与顺序、缺集提示、启动 / 取消 / 重试 / 删除、集间过渡说明。
 *
 * 数据通道：`GET delivery/compilations`（列表行）→ 找到本画幅 + 语言的合集 → `GET delivery/compilations/:id`（快照：
 * 成员、有效状态、过期原因）；写操作走 `members`（追加 POST / 重排 PUT / 移除 DELETE）、`start / retry / cancel`、
 * 合集 `DELETE`，成功后失效合集查询。缺的集（项目里有、合集里没有的）各用自己的「正式模式」预检取得当前成功成片
 * 的时间线，才能追加；没有可追加的成片时说明原因，不给按钮。
 * 状态与动作（互斥）：preview 可改成员、可启动；queued / running 只能取消（成员锁定）；failed / cancelled 可重试；
 * succeeded 且未过期只展示；过期（成员成片已变）提示删除后重建。成员只能是非草稿、出厂检查通过的成片（服务端校验），
 * 草稿永不进合集，说明常驻。
 * 错误：`series_blocked` 带 `missingEpisodeIds`，点名缺的集；其余码走白话映射。
 * 过渡（U-4）：只做说明，参数由服务端固定（0.3 s 淡出 + 0.5 s 黑场 + 0.3 s 淡入）。
 */
import { CHIP_TONE_CLASSES, type ChipTone } from "@/components/chipTone";
import {
  ASSEMBLY_ASPECTS,
  type AssemblyAspect,
  compilationQueryKey,
  compilationsQueryKey,
  useCompilationList,
  useCompilationSnapshot,
  useEpisodeReadiness,
} from "@/lib/client/deliveryAssembly";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import {
  type ActionFailure,
  actionFailureText,
  submitAction,
  useServerAction,
} from "@/lib/client/serverActions";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { dictLookup } from "@/lib/i18n/lookup";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { MediaPreview } from "../MediaPreview";

export interface SeriesEpisode {
  id: string;
  name: string;
  episode: number;
}

const STATUS_TONE: Record<string, ChipTone> = {
  preview: "neutral",
  queued: "running",
  running: "running",
  succeeded: "success",
  failed: "danger",
  cancelled: "neutral",
  stale: "warning",
};

export function SeriesCompilationPanel({
  projectId,
  locale,
  episodes,
}: {
  projectId: string;
  locale: string;
  episodes: readonly SeriesEpisode[];
}) {
  const { t } = useI18n();
  const list = useCompilationList(projectId);
  return (
    <section
      id="delivery-compilation"
      tabIndex={-1}
      className="panel delivery-compilation-desk space-y-3 p-4"
      aria-labelledby="series-heading"
    >
      <div>
        <h2 id="series-heading" className="text-18 font-medium text-fg-heading">
          {t.seriesTitle}
        </h2>
        <p className="mt-1 text-12 text-fg-subtle">{t.seriesIntro}</p>
        <p className="mt-1 text-12 text-fg-subtle">{t.seriesTransitionNote}</p>
      </div>
      {list.isLoading ? (
        <p className="text-13 text-fg-subtle">{t.loading}</p>
      ) : (
        <div className="delivery-aspect-grid gap-3">
          {ASSEMBLY_ASPECTS.map((aspect) => (
            <AspectCompilation
              key={aspect}
              projectId={projectId}
              locale={locale}
              aspect={aspect}
              episodes={episodes}
              compilationId={
                (list.data?.compilations ?? []).find(
                  (row) => row.aspectRatio === aspect && row.locale === locale,
                )?.id ?? null
              }
            />
          ))}
        </div>
      )}
    </section>
  );
}

function AspectCompilation({
  projectId,
  locale,
  aspect,
  episodes,
  compilationId,
}: {
  projectId: string;
  locale: string;
  aspect: AssemblyAspect;
  episodes: readonly SeriesEpisode[];
  compilationId: string | null;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const snapshotQuery = useCompilationSnapshot(projectId, compilationId);
  const action = useServerAction();
  const aspectLabel = aspect === "16:9" ? t.deliveryAspectLandscape : t.deliveryAspectPortrait;
  const snapshot = snapshotQuery.data;
  const base = `/api/projects/${projectId}/delivery/compilations`;

  function refresh() {
    queryClient.invalidateQueries({ queryKey: compilationsQueryKey(projectId) });
    if (compilationId)
      queryClient.invalidateQueries({ queryKey: compilationQueryKey(projectId, compilationId) });
    invalidateTasksQuery(queryClient, projectId);
  }

  async function send(url: string, method: string, json?: unknown) {
    const done = await action.run(() =>
      submitAction(url, { method, ...(json !== undefined ? { json } : {}) }),
    );
    if (done) refresh();
    return done;
  }

  const episodeName = (id: string) => {
    const found = episodes.find((episode) => episode.id === id);
    return found
      ? found.name || interpolateMessage(t.deliveryEpisodeFallbackName, { episode: found.episode })
      : id;
  };

  function failureText(failure: ActionFailure) {
    const base = actionFailureText(failure, t);
    const missing = failure.detail?.missingEpisodeIds;
    if (failure.code === "series_blocked" && Array.isArray(missing)) {
      return `${base} (${missing
        .filter((id): id is string => typeof id === "string")
        .map(episodeName)
        .join(", ")})`;
    }
    return base;
  }

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-14 font-medium text-fg">{aspectLabel}</h3>
      {snapshot && (
        <span
          className={`chip ${CHIP_TONE_CLASSES[STATUS_TONE[snapshot.effectiveStatus] ?? "neutral"]}`}
        >
          {(snapshot.effectiveStatus === "running" || snapshot.effectiveStatus === "queued") && (
            <Loader2 size={12} className="mr-1 inline animate-spin" />
          )}
          {dictLookup(t, `deliveryQualityStatus_${snapshot.effectiveStatus}`) ??
            snapshot.effectiveStatus}
        </span>
      )}
    </div>
  );

  const errorBox = action.failure && (
    <p
      role="alert"
      className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
    >
      {failureText(action.failure)}
    </p>
  );

  if (!compilationId || !snapshot) {
    return (
      <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
        {header}
        {compilationId ? (
          <p className="text-13 text-fg-subtle">{t.loading}</p>
        ) : (
          <button
            type="button"
            className="btn btn-xs"
            disabled={action.busy}
            onClick={() => send(base, "POST", { aspect, locale })}
          >
            {t.seriesCreate}
          </button>
        )}
        {errorBox}
      </div>
    );
  }

  const status = snapshot.effectiveStatus;
  const editable = status === "preview";
  const memberIds = snapshot.members.map((member) => member.scriptEpisodeId);
  const missing = episodes.filter((episode) => !memberIds.includes(episode.id));
  const deletable = status !== "queued" && status !== "running";

  function move(index: number, delta: -1 | 1) {
    const next = [...memberIds];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target] as string, next[index] as string];
    void send(`${base}/${compilationId}/members`, "PUT", { episodeIds: next });
  }

  return (
    <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
      {header}
      <ol className="space-y-1" data-testid={`series-members-${aspect}`}>
        {snapshot.members.map((member, index) => (
          <li
            key={member.id}
            className="flex flex-wrap items-center justify-between gap-2 text-13 text-fg"
          >
            <span className="min-w-0 truncate">
              {index + 1}. {episodeName(member.scriptEpisodeId)}
            </span>
            {editable && (
              <span className="flex shrink-0 gap-1">
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={action.busy || index === 0}
                  onClick={() => move(index, -1)}
                >
                  {t.seriesMemberUp}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={action.busy || index === snapshot.members.length - 1}
                  onClick={() => move(index, 1)}
                >
                  {t.seriesMemberDown}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={action.busy}
                  onClick={() =>
                    send(`${base}/${compilationId}/members/${member.scriptEpisodeId}`, "DELETE")
                  }
                >
                  {t.seriesMemberRemove}
                </button>
              </span>
            )}
          </li>
        ))}
      </ol>

      {missing.length > 0 && (
        <div className="space-y-1">
          <p className="text-12 font-medium text-status-warning-fg">{t.seriesMissingTitle}</p>
          <ul className="space-y-1" data-testid={`series-missing-${aspect}`}>
            {missing.map((episode) => (
              <MissingEpisodeRow
                key={episode.id}
                projectId={projectId}
                locale={locale}
                aspect={aspect}
                episode={episode}
                label={episodeName(episode.id)}
                canAdd={editable && !action.busy}
                onAdd={(timelineId) =>
                  send(`${base}/${compilationId}/members`, "POST", {
                    scriptEpisodeId: episode.id,
                    timelineId,
                  })
                }
              />
            ))}
          </ul>
        </div>
      )}

      {snapshot.stale && <p className="text-12 text-status-warning-fg">{t.seriesStaleHint}</p>}
      {status === "failed" && snapshot.compilation.errorCode && (
        <p className="text-12 text-status-danger-fg">
          {actionFailureText({ code: snapshot.compilation.errorCode, codes: [], status: 0 }, t)}
        </p>
      )}
      {status === "succeeded" && snapshot.compilation.outputPath && (
        <MediaPreview
          projectId={projectId}
          src={snapshot.compilation.outputPath}
          kind="video"
          ratio={aspect}
          frame="stage"
        />
      )}
      {errorBox}

      <div className="flex flex-wrap gap-2">
        {status === "preview" && (
          <button
            type="button"
            className="btn btn-xs"
            disabled={action.busy || snapshot.members.length === 0}
            onClick={() => send(`${base}/${compilationId}/start`, "POST")}
          >
            {t.seriesStart}
          </button>
        )}
        {(status === "failed" || status === "cancelled") && (
          <button
            type="button"
            className="btn btn-xs"
            disabled={action.busy}
            onClick={() => send(`${base}/${compilationId}/retry`, "POST")}
          >
            {t.seriesRetry}
          </button>
        )}
        {(status === "queued" || status === "running") && (
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={action.busy}
            onClick={() => send(`${base}/${compilationId}/cancel`, "POST")}
          >
            {t.seriesCancel}
          </button>
        )}
        {deletable && (
          <button
            type="button"
            className="btn-ghost btn-xs text-status-danger-fg"
            disabled={action.busy}
            onClick={() => send(`${base}/${compilationId}`, "DELETE")}
          >
            {t.seriesDelete}
          </button>
        )}
      </div>
    </div>
  );
}

/** 缺的一集：取它「正式模式」的预检，有当前成功成片的时间线才能追加。 */
function MissingEpisodeRow({
  projectId,
  locale,
  aspect,
  episode,
  label,
  canAdd,
  onAdd,
}: {
  projectId: string;
  locale: string;
  aspect: AssemblyAspect;
  episode: SeriesEpisode;
  label: string;
  canAdd: boolean;
  onAdd: (timelineId: string) => void;
}) {
  const { t } = useI18n();
  const readiness = useEpisodeReadiness({
    projectId,
    episodeId: episode.id,
    aspect,
    locale,
    draft: false,
  });
  const timeline = readiness.data?.timeline;
  const usable = timeline && timeline.effectiveStatus === "succeeded" && !timeline.stale;
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 text-13 text-fg-muted">
      <span className="min-w-0 truncate">{label}</span>
      {usable ? (
        <button
          type="button"
          className="btn btn-outline btn-xs"
          disabled={!canAdd}
          onClick={() => onAdd(timeline.id)}
        >
          {t.seriesAddEpisode}
        </button>
      ) : (
        <span className="text-12 text-fg-subtle">{t.seriesMissingNotReady}</span>
      )}
    </li>
  );
}

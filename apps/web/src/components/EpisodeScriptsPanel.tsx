"use client";

/** 分集剧本写作桌：正文按需加载，草稿留在原集直至保存或确认丢弃。 */
import { useConfirm } from "@/components/ConfirmDialog";
import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StreamingTextView } from "@/components/StreamingOutput";
import { EpisodeRevisionHistory } from "@/components/production/EpisodeRevisionHistory";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import {
  type GenerationStreamSlice,
  isStreaming,
  useGenerationStream,
  useGenerationStreamsByPrefix,
} from "@/lib/client/generationStream";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { projectSummariesQueryOptions } from "@/lib/client/projects";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { type TaskRow, tasksQueryKey } from "@/lib/client/taskQueueStore";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  activeEpisodeScriptTask,
  diffEpisodeScriptTasks,
  formatElapsed,
  isEpisodeLimitReached,
} from "./EpisodeScriptsPanel.logic";

/** 列表行所需的剧集字段（不含正文，正文按需单独拉）。 */
export interface EpisodeSummary {
  id: string;
  /** 集号，从 1 开始，用于 EP 徽标与 Agent 的 ep#N 流键。 */
  episode: number;
  name: string;
  /** 抽取任务状态枚举，随行返回；本列表不展示它。 */
  extractState: string;
  /** `null` 表示这集没失败过；非空是任务失败原因。 */
  errorReason: string | null;
  /** 乐观并发版本号，保存时作为 `expectedVersion` 回传。 */
  version: number;
  /** 最后更新时间，epoch 毫秒。 */
  updatedAt: number;
}

/** 选中剧集的完整数据：摘要字段加正文。 */
export interface EpisodeFull extends EpisodeSummary {
  content: string;
}

export function EpisodeScriptsPanel({
  projectId,
  onFocusEpisode,
  requestedEpisodeId,
}: {
  projectId: string;
  requestedEpisodeId?: string | null;
  onFocusEpisode?: (episodeId: string) => void;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const [chosenId, setSelectedId] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ episodes: EpisodeSummary[] }>(
      5000,
      (data) => data?.episodes,
    ),
  });

  const rows = episodes.data?.episodes ?? [];
  const requested = rows.find((row) => row.id === requestedEpisodeId)?.id ?? null;
  const selectedId = chosenId ?? requested ?? rows[0]?.id ?? null;
  const appliedRequest = useRef<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  const [conflict, setConflict] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const discardMessage = locale === "zh"
    ? "切换分集会丢弃当前未保存的更改。"
    : locale === "ja"
      ? "エピソードを切り替えると、未保存の変更が破棄されます。"
      : "Switching episodes will discard unsaved changes.";
  const overwriteMessage = locale === "zh"
    ? "保存此草稿将覆盖当前已保存的版本。是否继续？"
    : locale === "ja"
      ? "この下書きを保存すると、現在の保存済みバージョンが上書きされます。続行しますか？"
      : "Saving this draft will replace the current saved version. Continue?";
  const closeEditor = () => {
    setEditing(false);
    setDraft("");
    setConflict(false);
    setBaseVersion(null);
  };
  const switchEpisode = async (id: string) => {
    if (id === selectedId) return;
    if (editing && !(await confirm({ message: discardMessage, confirmLabel: t.rewriteDiscard, destructive: true }))) return;
    closeEditor();
    setSelectedId(id);
    setHistoryOpen(false);
    onFocusEpisode?.(id);
  };

  // 外部深链在编辑结束后再应用，不能抢走原集的编辑器。
  useEffect(() => {
    if (!requested) appliedRequest.current = null;
    if (!requested || editing || appliedRequest.current === requested) return;
    appliedRequest.current = requested;
    if (requested !== selectedId) {
      setSelectedId(requested);
      setHistoryOpen(false);
    }
  }, [editing, requested, selectedId]);

  useEffect(() => {
    if (!editing) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [editing]);

  const selected = useQuery({
    queryKey: ["episode", projectId, selectedId],
    queryFn: () =>
      api<{ episode: EpisodeFull }>(`/api/projects/${projectId}/episodes/${selectedId}`),
    enabled: !!selectedId,
  });

  // 任务查询：与生成按钮共用同一个 key，轮询策略也相同（有活动任务才 1.5s 一次）；这里只读行。
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskRow[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) =>
      (query.state.data?.tasks ?? []).some(
        (task) => task.state === "pending" || task.state === "running",
      )
        ? 1500
        : false,
  });
  const projects = useQuery(projectSummariesQueryOptions());
  const totalEpisodes = projects.data?.projects.find((p) => p.id === projectId)?.episodeCount;
  const activeTask = activeEpisodeScriptTask(tasks.data?.tasks ?? []);

  // 分集剧本任务离开活动态（成功、失败、取消）时失效剧集列表：列表只在含活动行时轮询，新集还没有行。
  const activeTaskIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const diff = diffEpisodeScriptTasks(activeTaskIds.current, tasks.data?.tasks ?? []);
    activeTaskIds.current = diff.activeIds;
    if (diff.finished) {
      void queryClient.invalidateQueries({ queryKey: ["episodes", projectId] });
      void queryClient.invalidateQueries({ queryKey: ["episode", projectId] });
    }
  }, [tasks.data, queryClient, projectId]);

  // 已用时每秒重算一次；只在有活动任务时起定时器。
  const [now, setNow] = useState(() => Date.now());
  const activeTaskId = activeTask?.id ?? null;
  useEffect(() => {
    if (!activeTaskId) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeTaskId]);

  const cancelTask = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/cancel`, { method: "POST" }),
    onSuccess: () => invalidateTasksQuery(queryClient, projectId),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.episodeScriptsCancelFailed;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "episode-cancel" });
    },
  });

  const invalidate = () => {
    // 列表与当前详情两个键都要失效：写操作会同时改行摘要（版本、名称）与正文。
    queryClient.invalidateQueries({ queryKey: ["episodes", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode", projectId, selectedId] });
  };

  const create = useMutation({
    // 新集在服务端生成，id 由响应带回，因此成功后直接选中它；失败走全局反馈条，不弹窗。
    mutationFn: () =>
      api<{ episode: EpisodeFull }>(`/api/projects/${projectId}/episodes`, {
        method: "POST",
        json: {},
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(["episode", projectId, data.episode.id], data);
      setSelectedId(data.episode.id);
      setHistoryOpen(false);
      onFocusEpisode?.(data.episode.id);
      invalidate();
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToCreateEpisode;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "episode-create" });
    },
  });

  const save = useMutation({
    mutationFn: (next: { name: string; content: string; expectedVersion: number }) =>
      api<{ episode: EpisodeFull }>(`/api/projects/${projectId}/episodes/${selectedId}`, {
        method: "PUT",
        json: next,
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(["episode", projectId, data.episode.id], data);
      void queryClient.invalidateQueries({ queryKey: ["episode-revisions", projectId, data.episode.id] });
      invalidate();
    },
    onError: (error) => {
      if (error instanceof Error && error.message === "version_conflict") {
        setConflict(true);
        invalidate();
        useFeedbackStore
          .getState()
          .notify({ tone: "error", message: t.versionConflict, mergeKey: "episode-save" });
        return;
      }
      const message = error instanceof Error ? error.message : t.failedToSaveEpisode;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "episode-save" });
    },
  });

  const remove = useMutation({
    // 删除不检查版本；成功后清空选中，避免详情查询继续指向已删除的 id。
    mutationFn: (id: string) =>
      api(`/api/projects/${projectId}/episodes/${id}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      closeEditor();
      setHistoryOpen(false);
      queryClient.setQueryData<{ episodes: EpisodeSummary[] }>(["episodes", projectId], (data) =>
        data && { episodes: data.episodes.filter((row) => row.id !== id) },
      );
      setSelectedId(null);
      invalidate();
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToDeleteEpisode;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "episode-remove" });
    },
  });

  /** 先确认再删：取消或确认框被关掉都不发请求。 */
  const removeSelectedEpisode = async () => {
    if (!selectedId) return;
    if (
      !(await confirm({
        title: t.deleteEpisodeTitle,
        message: t.deleteEpisodeBody,
        confirmLabel: t.delete,
        destructive: true,
      }))
    )
      return;
    remove.mutate(selectedId);
  };

  const episode = selected.data?.episode;

  // Agent 写剧本时用的流键有两种：页面已选中时按真实 id，未选中时按推断出的集号；两个都订阅，谁能用用谁。
  const streamById = useGenerationStream(selectedId ? `episode_script:${selectedId}` : null);
  const streamByNum = useGenerationStream(episode ? `episode_script:ep#${episode.episode}` : null);
  const stream = pickActiveStream(streamById, streamByNum);

  const incoming = useGenerationStreamsByPrefix("episode_script:").filter(
    (slice) => isStreaming(slice) && !rows.some((row) =>
      slice.key === `episode_script:${row.id}` || slice.key === `episode_script:ep#${row.episode}`,
    ),
  );

  // 历史组件只刷新修订查询；修订头变动后同步正文（恢复）和列表。
  useEffect(() => {
    if (!historyOpen || !selectedId) return;
    const prefix = ["episode-revisions", projectId, selectedId];
    const cache = queryClient.getQueryCache();
    let version = Math.max(-1, ...queryClient.getQueriesData<{ version: number }>({ queryKey: prefix })
      .map(([, data]) => data?.version ?? -1));
    return cache.subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success" ||
        !prefix.every((part, index) => event.query.queryKey[index] === part)) return;
      const next = (event.query.state.data as { version?: number } | undefined)?.version;
      if (next === undefined || next <= version) return;
      version = next;
      void queryClient.invalidateQueries({ queryKey: ["episode", projectId, selectedId] });
      void queryClient.invalidateQueries({ queryKey: ["episodes", projectId] });
    });
  }, [historyOpen, projectId, queryClient, selectedId]);

  const limitReached = isEpisodeLimitReached(rows.length, totalEpisodes);
  const elapsedFrom = activeTask?.startTime ?? activeTask?.createdAt ?? now;

  return (
    <div className="script-writing-surface">
      <div className="script-reader-layout">
        {selectedId && (
          <div className="script-reader-bar">
            <label className="script-episode-picker text-13 text-fg-muted">
              {t.selectEpisode}
              <select
                className="input"
                value={selectedId}
                disabled={save.isPending || remove.isPending || create.isPending}
                onChange={(event) => void switchEpisode(event.target.value)}
              >
                {!rows.some((row) => row.id === selectedId) && (
                  <option value={selectedId}>{episode?.name ?? t.loading}</option>
                )}
                {rows.map((row) => (
                  <option key={row.id} value={row.id}>#{row.episode} · {row.name || t.empty}</option>
                ))}
              </select>
            </label>
          </div>
        )}
        <div className="script-reader-slot">
          {episodes.isLoading || (selectedId && selected.isLoading) ? (
            <LoadingPanel label={t.loading} className="min-h-32" />
          ) : (episodes.isError && !episodes.data) || (selectedId && selected.isError && !episode) ? (
            <div role="alert" className="panel space-y-2 p-4">
              <p>{t.failedToLoadWorkspace}</p>
              <button type="button" className="btn-ghost" onClick={() => void (selectedId ? selected.refetch() : episodes.refetch())}>
                {t.retry}
              </button>
            </div>
          ) : episode ? (
            <article className="script-reader">
              {editing && (conflict || baseVersion !== episode.version) && (
                <div className="panel space-y-2 p-3" role="alert">
                  <p>{t.versionConflict}</p>
                  <details className="text-13">
                    <summary className="cursor-pointer">v{episode.version} · {episode.name}</summary>
                    <p className="whitespace-pre-wrap">{episode.content}</p>
                  </details>
                </div>
              )}
              <MarkdownEditor
                key={episode.id}
                content={episode.content}
                title={episode.name}
                titlePlaceholder={t.episodeTitle}
                saving={save.isPending}
                draftState={{
                  value: draft,
                  editing,
                  onChange: setDraft,
                  onEditingChange: (next) => {
                    if (next) {
                      if (create.isPending || remove.isPending) return;
                      setSelectedId(episode.id);
                      setHistoryOpen(false);
                      setBaseVersion(episode.version);
                      setEditing(true);
                    } else closeEditor();
                  },
                }}
                onSave={async ({ content, title }) => {
                  let expectedVersion = baseVersion ?? episode.version;
                  if (conflict) {
                    if (selected.isFetching || !(await confirm({
                      message: overwriteMessage,
                      confirmLabel: t.save,
                      destructive: true,
                    }))) throw new Error("save_not_confirmed");
                    expectedVersion = episode.version;
                  }
                  await save.mutateAsync({ name: title ?? episode.name, content, expectedVersion });
                }}
                heightClass="min-h-48"
                streaming={stream ? { text: stream.text, active: isStreaming(stream) } : undefined}
              />
            </article>
          ) : incoming.length === 0 && (
            <EmptyState spec={{ variant: "action", iconKey: "action", titleKey: "workflowGuideEmptyActionTitle", bodyKey: "noEpisodes" }} />
          )}
        </div>
      </div>

      {(activeTask || incoming.length > 0) && (
        <section aria-label={t.generating} className="panel script-progress space-y-2">
          {activeTask && (
            <div role="status" className="script-progress-line text-12 text-fg-muted">
              <span className="tabular-nums">
                {interpolateMessage(t.episodeScriptsElapsed, {
                  time: formatElapsed(now - elapsedFrom),
                })}
              </span>
              <button
                type="button"
                className="btn-ghost"
                disabled={cancelTask.isPending}
                onClick={() => cancelTask.mutate(activeTask.id)}
              >
                {t.cancel}
              </button>
            </div>
          )}

          {incoming.map((s) => (
            <div key={s.key} className="panel result-surface p-3">
              <StreamingTextView text={s.text} className="text-14" plain />
            </div>
          ))}
        </section>
      )}

      <details className="panel script-secondary" open={episode ? undefined : true}>
        <summary>{t.uiActions}</summary>
        <div className="script-action-row">
          {/* Agent 正在写新集时先收起派发入口，避免同一时间再派一集。 */}
          {incoming.length === 0 &&
            (limitReached ? (
              <div className="flex flex-col items-start gap-1">
                <button type="button" className="btn btn-secondary" disabled>
                  {t.generateNextEpisode}
                </button>
                <p className="max-w-xs text-12 text-fg-subtle">
                  {interpolateMessage(t.episodeScriptsLimitReached, { count: totalEpisodes ?? 0 })}
                </p>
              </div>
            ) : (
              <CreativeDocumentGenerateButton
                projectId={projectId}
                target="episode_script"
                label={t.generateNextEpisode}
              />
            ))}
          <button
            type="button"
            className="btn-ghost"
            disabled={create.isPending || editing}
            onClick={() => create.mutate()}
          >
            {t.newEpisode}
          </button>
          {episode && (
            <button
              type="button"
              className="btn-ghost text-status-danger-fg"
              disabled={editing || remove.isPending}
              onClick={removeSelectedEpisode}
            >
              {t.delete}
            </button>
          )}
        </div>
      </details>

      {episode && !editing && (
        <details key={episode.id} className="panel script-secondary" onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
          <summary>{t.episodeRevisionHistory}</summary>
          {historyOpen && (
            <EpisodeRevisionHistory
              projectId={projectId}
              episodeId={episode.id}
              labels={{
                title: t.episodeRevisionHistory,
                retention: (limit) => t.episodeRevisionRetention.replace("{limit}", String(limit)),
                savePointName: t.episodeRevisionSavePointName,
                createSavePoint: t.episodeRevisionCreateSavePoint,
                loading: t.loading,
                loadFailed: t.episodeRevisionLoadFailed,
                automaticSnapshot: (version) => t.episodeRevisionAutomaticSnapshot.replace("{version}", String(version)),
                restore: t.restore,
                diffSummary: (changed, opaque) => t.episodeRevisionDiffSummary.replace("{changed}", String(changed)).replace("{opaque}", String(opaque)),
                restoreFailed: t.episodeRevisionRestoreFailed,
                nextPage: t.nextPage,
                previousPage: t.previousPage,
              }}
              onConfirmRestore={() => confirm({
                title: t.episodeRevisionRestoreTitle,
                message: t.episodeRevisionRestoreConfirm,
                confirmLabel: t.restore,
                destructive: true,
              })}
            />
          )}
        </details>
      )}
      {dialog}
    </div>
  );
}

/** 在几个流切片里挑信息量最大的：优先正在流的，没有再取第一个存在的（已结束但内容还在）。 */
function pickActiveStream(
  ...slices: (GenerationStreamSlice | null)[]
): GenerationStreamSlice | null {
  return slices.find((slice) => isStreaming(slice)) ?? slices.find(Boolean) ?? null;
}

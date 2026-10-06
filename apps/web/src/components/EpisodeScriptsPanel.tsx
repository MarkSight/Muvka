"use client";

/**
 * 多集剧本账本（项目 1:N 剧集）：列出全部剧集，并为选中那集提供「先读后改」的 markdown 编辑器。
 *
 * 数据通道：`episodes` 列表查询（有活动任务时 5s 轮询，空闲停）、按选中 id 打开的 `episode` 详情查询，
 * 以及 PUT/POST/DELETE 同一路由的写请求；剧集正文通常由 Agent 的 `<scriptItem>` 输出写入，手工新建与
 * 编辑是给修稿和导入用的。
 * 边界：任务派发归 `CreativeDocumentGenerateButton`，正文渲染与保存 UI 归 `MarkdownEditor`，删除确认归
 * `ConfirmDialog`（走组件内 `useConfirm`，不用浏览器原生确认框）。
 * 状态集合：列表 loading、列表空（含 Agent 正在写的「incoming」流卡片）、详情 loading、详情错误（不额外
 * 渲染）、保存中（编辑器禁用）、删除中。空列表且有 incoming 流时不显示空态，先让流内容占位。
 * 刷新与进度：任务查询（`tasksQueryKey`）里分集剧本任务离开活动态时失效 episodes 查询（新集在列表里还没
 * 有行，列表自己的轮询不会触发）；生成中显示已用时与「取消」（`tasks/{id}/cancel`）；已有集数达到项目总集数
 * （项目摘要的 `episodeCount`）时禁用「生成下一集」并提示。
 * 响应式：窄屏单列纵向堆叠，`lg` 起选中某集后列表在左、编辑器在右（不必滚过整张列表）；行内元素 `truncate`。动画：仅加载面板与按钮的既有动画。
 * 不变量：写回带 `expectedVersion`（选中的版本号），并发改动会被服务端拒绝而不是覆盖；删除必须先过确认。
 * 被 `EpisodeScriptsPanel.test.ts`、`progressiveLoading.test.ts`、`EmptyState.test.tsx` 按源码文本扫描：
 * 不得出现浏览器原生确认框调用，必须保留 `episodes.isLoading`、`selected.isLoading` 与 `EmptyState`。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StreamingTextView } from "@/components/StreamingOutput";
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
  episodeEditorKey,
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

/**
 * 剧集列表 + 选中集的编辑器。
 *
 * `selectedId` 是组件内 state（点已选中的行会取消选中）；正文来自详情查询，编辑草稿留在 `MarkdownEditor`
 * 内部，保存成功才以服务端内容为准。`onFocusEpisode` 让宿主页面同步它自己的选中态（例如工作区 tab）。
 */
export function EpisodeScriptsPanel({
  projectId,
  onFocusEpisode,
}: {
  projectId: string;
  onFocusEpisode?: (episodeId: string) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ episodes: EpisodeSummary[] }>(
      5000,
      (data) => data?.episodes,
    ),
  });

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
      setSelectedId(data.episode.id);
      invalidate();
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToCreateEpisode;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "episode-create" });
    },
  });

  const save = useMutation({
    // 带 expectedVersion 的乐观并发写：版本落后时服务端拒绝，避免覆盖 Agent 或别处的更新；
    // 失败只在反馈条提示，编辑器里的草稿不丢，用户可以再存一次。
    mutationFn: (next: { name: string; content: string }) =>
      api(`/api/projects/${projectId}/episodes/${selectedId}`, {
        method: "PUT",
        json: { ...next, expectedVersion: selected.data?.episode?.version ?? 0 },
      }),
    onSuccess: invalidate,
    onError: (error) => {
      if (error instanceof Error && error.message === "version_conflict") {
        // 409 = 这一集在别的窗口/Agent 已被更新。失效列表与详情拿回最新版本，否则 staleTime 内
        // 重试永远带着旧 expectedVersion 再撞 409；草稿不自动覆盖，按编辑器版本 key 的既有语义
        // 交给用户核对后再保存。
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
    onSuccess: () => {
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

  const rows = episodes.data?.episodes ?? [];
  const episode = selected.data?.episode;

  // Agent 写剧本时用的流键有两种：页面已选中时按真实 id，未选中时按推断出的集号；两个都订阅，谁能用用谁。
  const streamById = useGenerationStream(selectedId ? `episode_script:${selectedId}` : null);
  const streamByNum = useGenerationStream(episode ? `episode_script:ep#${episode.episode}` : null);
  const stream = pickActiveStream(streamById, streamByNum);

  // Agent 还在写的新集还没有行，选不中，所以把这类活动流收成只读的「incoming」卡片显示；
  // 已有对应剧集行的流由列表行自身体现，不再重复渲染。
  const incoming = useGenerationStreamsByPrefix("episode_script:").filter(
    (s) => isStreaming(s) && !rows.some((ep) => s.key === `episode_script:${ep.id}`),
  );

  const limitReached = isEpisodeLimitReached(rows.length, totalEpisodes);
  const elapsedFrom = activeTask?.startTime ?? activeTask?.createdAt ?? now;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-14 font-medium text-fg-heading">{t.episodeScripts}</h2>
        <div className="flex items-start gap-2">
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
            disabled={create.isPending}
            onClick={() => create.mutate()}
          >
            {t.newEpisode}
          </button>
        </div>
      </div>

      {activeTask && (
        <div className="flex items-center gap-3 text-12 text-fg-muted">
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

      <div className={selectedId ? "grid gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" : ""}>
        {episodes.isLoading ? (
          <LoadingPanel label={t.loading} className="min-h-32" />
        ) : rows.length === 0 && incoming.length === 0 ? (
          <EmptyState
            spec={{
              variant: "action",
              iconKey: "action",
              titleKey: "workflowGuideEmptyActionTitle",
              bodyKey: "noEpisodes",
              primaryCta: { labelKey: "newEpisode", onClick: () => create.mutate() },
            }}
          />
        ) : (
          <div className="panel divide-y divide-line self-start">
            {rows.map((ep) => (
              <button
                type="button"
                key={ep.id}
                className={`flex w-full items-center gap-3 px-3 py-2 text-left text-13 hover:bg-hover ${
                  selectedId === ep.id ? "bg-chip" : ""
                }`}
                onClick={() => {
                  // 点已选中的行取消选中；同时把选中变化告诉宿主页面。
                  onFocusEpisode?.(ep.id);
                  setSelectedId(selectedId === ep.id ? null : ep.id);
                }}
              >
                <span className="chip w-12 shrink-0 justify-center bg-chip tabular-nums text-fg-muted">
                  EP{ep.episode}
                </span>
                <span className="flex-1 truncate text-fg">{ep.name || t.empty}</span>
                <span className="text-12 text-fg-subtle">v{ep.version}</span>
                <span className="text-12 text-fg-subtle">
                  {new Date(ep.updatedAt).toLocaleString()}
                </span>
              </button>
            ))}
          </div>
        )}
        {selectedId &&
          (selected.isLoading ? (
            <LoadingPanel label={t.loading} className="min-h-[50vh]" />
          ) : (
            episode && (
              <MarkdownEditor
                // key 随版本变化重建编辑器（草稿随后端版本走），见 `episodeEditorKey`。
                key={episodeEditorKey(episode)}
                content={episode.content}
                title={episode.name}
                titlePlaceholder={t.episodeTitle}
                saving={save.isPending}
                onSave={({ content, title }) =>
                  save.mutateAsync({ name: title ?? episode.name, content })
                }
                heightClass="min-h-[50vh]"
                streaming={stream ? { text: stream.text, active: isStreaming(stream) } : undefined}
                toolbar={
                  <button
                    type="button"
                    className="btn-ghost text-status-danger-fg"
                    disabled={remove.isPending}
                    onClick={removeSelectedEpisode}
                  >
                    {t.delete}
                  </button>
                }
              />
            )
          ))}
      </div>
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

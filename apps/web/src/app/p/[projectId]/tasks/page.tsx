"use client";

/**
 * 任务队列页：列出项目的全部任务行，按状态过滤，支持单条停止/重试与失败任务的批量重试。
 *
 * 数据通道：`["tasks", projectId]` 一份查询（`refetchInterval` 2500ms 轮询）；长文本任务另外订阅
 * `useGenerationStream(taskLiveStreamKey(task, projectId))` 的实时片段，在任务行下方插一行预览。
 * 写操作走 `/tasks/{id}/retry|cancel` 与 `/tasks` 的 `cancel_unfinished` / `retry_batch` 动作，
 * 成功后由 `invalidateTasksQuery` 失效缓存，页面不改本地行。
 *
 * 状态集合：表格壳常驻（加载中在 tbody 里放 `LoadingPanel`）；项目一条任务都没有时显示 `EmptyState`
 * 引导，过滤无命中显示另一句提示，读或写失败只追加一条 `t.operationFailed` 提示条，不清已有行。
 *
 * 响应式：≥ md 用表格（`min-w-[800px]`，放在 `overflow-x-auto` 里）；< md 改为卡片列表（复用 `QueueTaskCard`），
 * 「全部停止」在窄屏移到页内整行按钮，不挤在工具行里被截断。
 * 分页：任务 API 的首页永远含全部活动任务，终态任务按 `nextCursor` 翻页；「加载更多」把后续页追加在
 * 本页本地，任何写操作成功后丢弃追加页并回到首页（行状态已变，旧页不可信）。
 * 失败分组：同类型同描述的失败任务折叠成一组，显示次数，可展开；全选仍覆盖全部失败项。
 *
 * 动画：只有处理中按钮上的 `animate-spin`。
 *
 * 不变量：
 *   1. 失败任务的勾选状态由页面持有（`useSelection`），批量栏只放全选与重试，勾选框必须贴在它真正
 *      选中的那一行上；
 *   2. 被 `tasksLayout.test.ts`、`progressiveLoading.test.ts`、`EmptyState.test.tsx` 与
 *      `resultVisualSystem.test.ts` 按源码文本扫描：不得出现结果视觉层的专属类名（测试用原始文本
 *      直接匹配），`LoadingPanel` 的引入与 `colSpan={7}` 也必须保留。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { StreamingItemList, StreamingTextView } from "@/components/StreamingOutput";
import {
  TaskFailureDetails,
  TaskMetadata,
  formatTaskModel,
  taskStepLabel,
} from "@/components/TaskMetadata";
import { useBatchActionSummary } from "@/components/queue/BatchActionSummary";
import { QueueTaskCard, getTaskNavigationPath } from "@/components/queue/QueueTaskCard";
import { TaskRetryButton } from "@/components/queue/TaskRetryButton";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { batchRetryMessage } from "@/lib/client/retryPolicy";
import { useSelection } from "@/lib/client/selection";
import { taskDescription } from "@/lib/client/taskDescription";
import { type TaskRow, deleteSelectedTasks, tasksQueryKey } from "@/lib/client/taskQueueStore";
import {
  formatTaskStreamItem,
  isTaskUnfinished,
  taskLiveStreamKey,
} from "@/lib/client/taskStreamPreview";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskType } from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Square, Trash2 } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { Fragment, useCallback, useMemo, useState } from "react";

/** 项目布局主区自带 `p-3 sm:p-6` 内边距；工具行要通栏，用负外边距抵掉。 */

/** 任务列表响应：`nextCursor` 非空表示还有更早的终态任务可翻页。 */
interface TasksResponse {
  tasks: TaskRow[];
  nextCursor?: string | null;
}

/** 失败分组：`leader` 是组内最新的一条，`rest` 是同类型同描述的其余失败项。 */
interface TaskGroup {
  key: string;
  leader: TaskRow;
  rest: TaskRow[];
}

/**
 * 把失败任务按「类型 + 描述」折叠成组，其余任务各自成组；组顺序跟随各组首条出现的位置。
 *
 * 同一操作反复失败会留下一长串内容相同的行，折叠后只显示最新一条和次数。非失败任务不分组，
 * 否则一条重试成功的任务会被并进失败组里看不见。
 */
function groupFailedTasks(
  tasks: readonly TaskRow[],
  describe: (task: TaskRow) => string,
): TaskGroup[] {
  const groups: TaskGroup[] = [];
  const failedByKey = new Map<string, TaskGroup>();
  for (const task of tasks) {
    if (task.state !== "failed") {
      groups.push({ key: task.id, leader: task, rest: [] });
      continue;
    }
    const key = `failed:${task.type}:${describe(task)}`;
    const existing = failedByKey.get(key);
    if (existing) {
      existing.rest.push(task);
      continue;
    }
    const group: TaskGroup = { key, leader: task, rest: [] };
    failedByKey.set(key, group);
    groups.push(group);
  }
  return groups;
}

/** 表头全选框的 id：批量栏在 md 以上用 `<label htmlFor>` 指向它，给表头那个窄框一个可见文案。 */
const SELECT_ALL_FAILED_ID = "tasks-select-all-failed";

function interpolate(template: string, values: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

/**
 * 任务队列页面：持有 `["tasks", projectId]` 查询与四个写操作（单条重试、单条停止、全部停止、单条删除），
 * 过滤档位记在本地 state。
 *
 * 写操作成功后只失效任务缓存，失败由全局默认 `onError` 统一提示（页面内另有 `t.operationFailed`
 * 提示条随 `isError` 点亮）；都不改本地行。过滤档位是纯展示过滤，不触发新请求。
 */
export default function TasksPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState("all");
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  // 「加载更多」追加的后续页；`moreCursor` 为 undefined 表示还没翻过页，沿用首页响应里的 nextCursor。
  const [extraTasks, setExtraTasks] = useState<TaskRow[]>([]);
  const [moreCursor, setMoreCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const { confirm, dialog } = useConfirm();

  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<TasksResponse>(`/api/projects/${projectId}/tasks`),
    refetchInterval: 2500,
  });

  // 写操作成功：失效首页缓存，并丢弃追加页（行状态已变，旧页不可信）
  const refreshAfterWrite = useCallback(async () => {
    setExtraTasks([]);
    setMoreCursor(undefined);
    await invalidateTasksQuery(queryClient, projectId);
  }, [queryClient, projectId]);

  // 失败提示交给 AppProviders 的全局 mutation `onError`（notify toast），这里不再各自覆盖。
  const retry = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/retry`, { method: "POST" }),
    onSuccess: refreshAfterWrite,
  });

  const cancelTask = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/cancel`, { method: "POST" }),
    onSuccess: refreshAfterWrite,
  });

  const cancelAll = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/tasks`, {
        method: "POST",
        json: { action: "cancel_unfinished" },
      }),
    onSuccess: refreshAfterWrite,
  });

  const deleteTask = useMutation({
    mutationFn: (taskId: string) =>
      api(`/api/projects/${projectId}/tasks/${taskId}/delete`, { method: "POST" }),
    onSuccess: refreshAfterWrite,
  });

  const confirmDelete = (task: TaskRow) =>
    void confirm({
      message: t.queueDeleteConfirm,
      confirmLabel: t.queueDelete,
      destructive: true,
    }).then((ok) => {
      if (ok) deleteTask.mutate(task.id);
    });

  // 首页（每 2.5s 刷新）优先，追加页只补首页里没有的行
  const allTasks = useMemo(() => {
    const firstPage = tasks.data?.tasks ?? [];
    const seen = new Set(firstPage.map((task) => task.id));
    return [...firstPage, ...extraTasks.filter((task) => !seen.has(task.id))];
  }, [tasks.data?.tasks, extraTasks]);
  const nextCursor = moreCursor === undefined ? (tasks.data?.nextCursor ?? null) : moreCursor;

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const page = await api<TasksResponse>(
        `/api/projects/${projectId}/tasks?cursor=${encodeURIComponent(nextCursor)}`,
      );
      setExtraTasks((prev) => [...prev, ...page.tasks]);
      setMoreCursor(page.nextCursor ?? null);
    } catch {
      setLoadMoreFailed(true);
    } finally {
      setLoadingMore(false);
    }
  };

  const hasUnfinished = allTasks.some(isUnfinished);
  const failedTasks = useMemo(() => allTasks.filter((task) => task.state === "failed"), [allTasks]);
  // 失败任务的勾选状态放在页面这一层（不在 `FailedBatchActions` 里）：勾选框要贴在被选中的表格行上，
  // 批量栏只放全选与重试。
  const failedSelection = useSelection(failedTasks.map((task) => task.id));
  const allFailedSelected =
    failedTasks.length > 0 && failedTasks.every((task) => failedSelection.selected.has(task.id));
  const selectAllFailedLabel = interpolate(t.tasksSelectAllFailed, { count: failedTasks.length });

  const matchesFilter = (task: TaskRow) =>
    filter === "all" || (filter === "active" ? isUnfinished(task) : task.state === filter);
  const visibleTasks = allTasks.filter(matchesFilter);
  // 平铺成「要显示的行」：每组只显示最新一条，展开后才显示组内其余失败项
  const rows = groupFailedTasks(visibleTasks, (task) => taskDescription(t, task)).flatMap(
    (group) => {
      const expanded = expandedGroups.has(group.key);
      return [
        { task: group.leader, group: group.rest.length > 0 ? group : null, expanded },
        ...(expanded ? group.rest.map((task) => ({ task, group: null, expanded })) : []),
      ];
    },
  );
  const toggleGroup = (key: string) =>
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const showEmpty = !tasks.isLoading && allTasks.length === 0;
  const showNoMatch = !tasks.isLoading && allTasks.length > 0 && visibleTasks.length === 0;

  const emptyState = (
    <EmptyState
      spec={{
        variant: "action",
        iconKey: "plus",
        titleKey: "workflowEmptyTasksTitle",
        bodyKey: "workflowEmptyTasksBody",
        primaryCta: {
          labelKey: "workflowEmptyTasksCta",
          href: `/p/${projectId}/production`,
        },
      }}
    />
  );

  const groupToggle = (group: TaskGroup, expanded: boolean) => (
    <span className="mt-1 flex flex-wrap items-center gap-2 text-12">
      <span className="chip text-fg-subtle">
        {interpolate(t.tasksFailedGroupCount, { count: group.rest.length + 1 })}
      </span>
      <button
        type="button"
        className="btn-ghost btn-xs"
        aria-expanded={expanded}
        onClick={() => toggleGroup(group.key)}
      >
        {interpolate(expanded ? t.tasksFailedGroupHide : t.tasksFailedGroupShowMore, {
          count: group.rest.length,
        })}
      </button>
    </span>
  );

  const stopAllIcon = cancelAll.isPending ? (
    <Loader2 size={12} className="animate-spin" />
  ) : (
    <Square size={12} />
  );

  return (
    <div className="stage-screen tasks-screen">
      <PageToolbar
        title={t.tasks}
        bleed
        actions={
          hasUnfinished ? (
            <button
              type="button"
              className="btn btn-outline inline-flex items-center gap-1.5"
              disabled={cancelAll.isPending}
              onClick={() => cancelAll.mutate()}
            >
              {stopAllIcon}
              {t.stopAllTasks}
            </button>
          ) : undefined
        }
      />
      <div className="tasks-layout">
        <nav className="tasks-filter-rail" aria-label={t.studioTaskFilters}>
          <div className="tasks-filter-choices">
            {/* 档位名与任务状态同名，只有 active 特殊：它按「未结束」判断，不是一个真实的状态值。 */}
            {[
              ["all", t.queueTabAll],
              ["active", t.uiActiveTasks],
              ["failed", t.queueTabFailed],
              ["succeeded", t.queueTabCompleted],
              ["cancelled", t.state_cancelled],
            ].map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter === value}
                className="stage-filter-choice"
                onClick={() => setFilter(value ?? "all")}
              >
                {label}
              </button>
            ))}
          </div>
        </nav>
        <div className="tasks-results">
          {(tasks.isError || retry.isError || cancelTask.isError || cancelAll.isError) && (
            <p role="alert" className="text-14 text-status-danger-fg">
              {t.operationFailed}
            </p>
          )}
          <div className="panel overflow-x-auto">
            <FailedBatchActions
              projectId={projectId}
              tasks={failedTasks}
              selection={failedSelection}
              selectAllLabel={selectAllFailedLabel}
              selectAllInputId={SELECT_ALL_FAILED_ID}
              onChanged={refreshAfterWrite}
            />
            <table className="hidden w-full min-w-[800px] text-left text-12 md:table">
              <thead className="text-fg-subtle">
                <tr>
                  <th className="w-8 px-3 py-2">
                    {failedTasks.length > 0 && (
                      <input
                        id={SELECT_ALL_FAILED_ID}
                        type="checkbox"
                        aria-label={selectAllFailedLabel}
                        title={selectAllFailedLabel}
                        checked={allFailedSelected}
                        onChange={() =>
                          allFailedSelected
                            ? failedSelection.clear()
                            : failedSelection.replaceAll(failedTasks.map((task) => task.id))
                        }
                      />
                    )}
                  </th>
                  <th className="truncate overflow-hidden min-w-[110px] whitespace-nowrap px-3 py-2 font-medium">
                    {t.taskType}
                  </th>
                  <th className="px-3 py-2 font-medium">{t.taskDescription}</th>
                  <th className="truncate overflow-hidden w-40 whitespace-nowrap px-3 py-2 font-medium">
                    {t.taskModel}
                  </th>
                  <th className="truncate overflow-hidden w-24 whitespace-nowrap px-3 py-2 font-medium">
                    {t.taskState}
                  </th>
                  <th className="truncate overflow-hidden w-24 whitespace-nowrap px-3 py-2 font-medium">
                    {t.uiDetails}
                  </th>
                  <th className="w-28 px-3 py-2 font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {tasks.isLoading && (
                  <tr>
                    <td colSpan={7} className="p-0">
                      <LoadingPanel label={t.loading} className="min-h-32 border-0" />
                    </td>
                  </tr>
                )}
                {rows.map(({ task, group, expanded }) => {
                  const step = taskStepLabel(t, task);
                  return (
                    <Fragment key={task.id}>
                      <tr data-task-state={task.state}>
                        <td className="px-3 py-2">
                          {task.state === "failed" && (
                            <input
                              type="checkbox"
                              aria-label={`${t.queueRetry}: ${taskDescription(t, task) || task.type}`}
                              checked={failedSelection.selected.has(task.id)}
                              onChange={() => failedSelection.toggle(task.id)}
                            />
                          )}
                        </td>
                        <td className="truncate min-w-[110px] whitespace-nowrap px-3 py-2 text-fg-muted">
                          {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
                          {step && <span className="block truncate text-fg-subtle">{step}</span>}
                        </td>
                        <td className="px-3 py-2 text-fg">
                          {taskDescription(t, task)}
                          {task.failureReason && <TaskFailureDetails reason={task.failureReason} />}
                          {group && groupToggle(group, expanded)}
                        </td>
                        <td className="max-w-40 px-3 py-2 text-fg-muted">
                          <span className="block truncate" title={task.model ?? undefined}>
                            {formatTaskModel(task.model, t)}
                          </span>
                        </td>
                        <td className="truncate whitespace-nowrap px-3 py-2">
                          <StateChip state={task.state} />
                          {task.retryCount > 0 && (
                            <span className="ml-1 text-fg-subtle">×{task.retryCount + 1}</span>
                          )}
                        </td>
                        <td className="truncate whitespace-nowrap px-3 py-2 text-fg-subtle">
                          <TaskMetadata task={task} />
                        </td>
                        <td className="w-28 px-3 py-2 text-right">
                          {isUnfinished(task) && (
                            <button
                              type="button"
                              className="btn-ghost btn-xs inline-flex items-center gap-1 whitespace-nowrap"
                              disabled={cancelTask.isPending}
                              onClick={() => cancelTask.mutate(task.id)}
                            >
                              {cancelTask.isPending && cancelTask.variables === task.id ? (
                                <Loader2 size={11} className="animate-spin" />
                              ) : (
                                <Square size={11} />
                              )}
                              {t.stop}
                            </button>
                          )}
                          {task.state === "failed" && (
                            <TaskRetryButton
                              failureReason={task.failureReason}
                              busy={retry.isPending && retry.variables === task.id}
                              disabled={retry.isPending}
                              onRetry={() => retry.mutate(task.id)}
                            />
                          )}
                          {task.state === "failed" && (
                            <button
                              type="button"
                              className="btn-ghost btn-xs inline-flex items-center gap-1 whitespace-nowrap text-status-danger-fg"
                              aria-label={t.queueDelete}
                              title={t.queueDelete}
                              disabled={deleteTask.isPending}
                              onClick={() => confirmDelete(task)}
                            >
                              {deleteTask.isPending && deleteTask.variables === task.id ? (
                                <Loader2 size={11} className="animate-spin" />
                              ) : (
                                <Trash2 size={11} aria-hidden />
                              )}
                            </button>
                          )}
                        </td>
                      </tr>
                      <TaskLiveStream projectId={projectId} task={task} />
                    </Fragment>
                  );
                })}
                {showNoMatch && (
                  <tr>
                    <td colSpan={7} className="p-6 text-center text-fg-subtle">
                      {t.uiNoMatchingTasks}
                    </td>
                  </tr>
                )}
                {showEmpty && (
                  <tr>
                    <td colSpan={7} className="p-3">
                      {emptyState}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="space-y-2 md:hidden">
            {tasks.isLoading && <LoadingPanel label={t.loading} className="min-h-32" />}
            {rows.map(({ task, group, expanded }) => (
              <div key={task.id} className="space-y-1">
                {task.state === "failed" && (
                  <label className="flex items-center gap-2 px-1 text-12 text-fg-subtle">
                    <input
                      type="checkbox"
                      checked={failedSelection.selected.has(task.id)}
                      onChange={() => failedSelection.toggle(task.id)}
                      aria-label={`${t.queueRetry}: ${taskDescription(t, task) || task.type}`}
                    />
                    {t.queueSelectForRetry}
                  </label>
                )}
                <QueueTaskCard
                  task={task}
                  onCancel={(next) => cancelTask.mutate(next.id)}
                  onRetry={(next) => retry.mutate(next.id)}
                  onDelete={confirmDelete}
                  onNavigate={(next) => {
                    const path = getTaskNavigationPath(next);
                    if (path) router.push(path);
                  }}
                  pendingAction={
                    cancelTask.isPending && cancelTask.variables === task.id
                      ? "cancel"
                      : retry.isPending && retry.variables === task.id
                        ? "retry"
                        : deleteTask.isPending && deleteTask.variables === task.id
                          ? "delete"
                          : null
                  }
                />
                {group && groupToggle(group, expanded)}
              </div>
            ))}
            {showNoMatch && <p className="p-6 text-center text-fg-subtle">{t.uiNoMatchingTasks}</p>}
            {showEmpty && emptyState}
          </div>
          {nextCursor && (
            <div className="space-y-2">
              <button
                type="button"
                className="btn-ghost btn-sm inline-flex w-full items-center justify-center gap-1.5"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? <Loader2 size={12} className="animate-spin" /> : null}
                {t.queueLoadMore}
              </button>
              {loadMoreFailed && (
                <p role="alert" className="text-center text-12 text-status-danger-fg">
                  {t.operationFailed}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
      {dialog}
    </div>
  );
}

/**
 * 失败任务的批量操作栏：全选/清空、重试和删除，报价取自选中任务共享的类型。
 *
 * 没有失败任务时隐藏。重试与删除均需确认，删除分批提交，中途失败也刷新列表。
 */
function FailedBatchActions({
  projectId,
  tasks,
  selection,
  selectAllLabel,
  selectAllInputId,
  onChanged,
}: {
  projectId: string;
  tasks: TaskRow[];
  selection: ReturnType<typeof useSelection>;
  /** 「选择全部失败项（N）」文案，由页面按失败总数拼好。 */
  selectAllLabel: string;
  /** 表头全选框的 id；md 以上本栏的文案标签指向它。 */
  selectAllInputId: string;
  /** 批量写操作成功后的刷新回调（页面负责失效缓存并丢弃追加页）。 */
  onChanged: () => Promise<void>;
}) {
  const { t } = useI18n();
  // 报价与耗时是按任务类型给的：从选中的任务推导（不是取第一条失败行），类型混杂时只报数量，
  // 确认弹窗才不会把整批说成另一种类型。
  const selectedTasks = tasks.filter((task) => selection.selected.has(task.id));
  const selectedTypes = new Set(selectedTasks.map((task) => task.type));
  const firstSelectedType = selectedTasks[0]?.type;
  const selectedTaskType: TaskType | null =
    selectedTasks.length > 0 && selectedTypes.size === 1 && firstSelectedType
      ? (firstSelectedType as TaskType)
      : null;
  const summary = useBatchActionSummary(projectId, selectedTaskType, selection.selected.size);
  const { confirm, dialog } = useConfirm();
  const selectedIds = selectedTasks.map((task) => task.id);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  if (tasks.length === 0) return null;

  const retrySelected = async () => {
    if (selectedIds.length === 0) return;
    const approved = await confirm({
      title: t.queueRetrySelected,
      message: batchRetryMessage(
        summary.message,
        selectedTasks.map((task) => task.failureReason),
        t,
      ),
      confirmLabel: t.queueRetrySelected,
    });
    if (!approved) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      await api(`/api/projects/${projectId}/tasks`, {
        method: "POST",
        json: { action: "retry_batch", taskIds: selectedIds },
      });
      await onChanged();
    } catch {
      setErrorMessage(t.operationFailed);
    } finally {
      setBusy(false);
    }
  };

  const deleteSelected = async () => {
    if (selectedIds.length === 0) return;
    const approved = await confirm({
      title: t.queueDeleteSelected,
      message: interpolate(t.queueDeleteSelectedConfirm, { count: selectedIds.length }),
      confirmLabel: t.queueDeleteSelected,
      destructive: true,
    });
    if (!approved) return;
    setDeleting(true);
    setErrorMessage(null);
    try {
      await deleteSelectedTasks(projectId, selectedIds);
      selection.clear();
    } catch {
      setErrorMessage(t.queueDeleteInterrupted);
    } finally {
      await onChanged();
      setDeleting(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line px-3 py-2 text-12">
      {/* 全选框的主位置在表头（md 以上）；这里 md 以上只给表头那个框配可见文案，窄屏没有表头，自带一个框 */}
      <label htmlFor={selectAllInputId} className="hidden text-fg-muted md:inline">
        {selectAllLabel}
      </label>
      <label className="inline-flex items-center gap-2 text-fg-muted md:hidden">
        <input
          type="checkbox"
          aria-label={selectAllLabel}
          checked={selectedIds.length === tasks.length}
          onChange={() =>
            selectedIds.length === tasks.length
              ? selection.clear()
              : selection.replaceAll(tasks.map((task) => task.id))
          }
        />
        {selectAllLabel}
      </label>
      <button
        type="button"
        className="btn-ghost btn-xs"
        disabled={busy || deleting || selectedIds.length === 0}
        onClick={() => void retrySelected()}
      >
        {t.queueRetrySelected}
      </button>
      <button
        type="button"
        className="btn-ghost btn-xs inline-flex items-center gap-1 text-status-danger-fg"
        disabled={busy || deleting || selectedIds.length === 0}
        onClick={() => void deleteSelected()}
      >
        {deleting ? (
          <Loader2 size={11} className="animate-spin" />
        ) : (
          <Trash2 size={11} aria-hidden />
        )}
        {t.queueDeleteSelected}
      </button>
      <span className="text-fg-subtle">{summary.loading ? t.loading : ""}</span>
      {errorMessage && (
        <p role="alert" className="text-status-danger-fg">
          {errorMessage}
        </p>
      )}
      {dialog}
    </div>
  );
}

/** `isTaskUnfinished` 的本页别名，统一过滤与按钮显示两处的判断口径。 */
function isUnfinished(task: TaskRow) {
  return isTaskUnfinished(task);
}

/**
 * 队列里运行中的长文本任务下方的实时预览行。
 *
 * 没有流或流已结束时不渲染任何内容（返回 null，表格里不留空行）；结构化条目优先，没有条目才退回
 * 纯文本视图。这里只是实时反馈，任务结果以数据库为准。
 */
function TaskLiveStream({ projectId, task }: { projectId: string; task: TaskRow }) {
  const stream = useGenerationStream(taskLiveStreamKey(task, projectId));
  if (!stream || !isStreaming(stream)) return null;
  return (
    <tr>
      <td colSpan={7} className="px-3 pb-3">
        <div className="max-h-48 overflow-y-auto rounded-lg border border-line bg-surface p-2">
          {stream.items.length > 0 ? (
            <StreamingItemList
              items={stream.items}
              className="text-12"
              renderItem={(item) => <TaskStreamItem item={item} />}
            />
          ) : (
            <StreamingTextView text={stream.text} className="text-12" plain />
          )}
        </div>
      </td>
    </tr>
  );
}

/**
 * 流条目的一行渲染：结构化格式化结果优先，拿不到就原样字符串化。
 *
 * `formatTaskStreamItem` 返回 null 表示这个条目不是它能识别的形状，这时不能丢数据，直接显示原文。
 */
function TaskStreamItem({ item }: { item: unknown }) {
  const formatted = formatTaskStreamItem(item);
  if (!formatted) {
    return <span>{String(item ?? "")}</span>;
  }
  return (
    <span>
      <span className="text-fg">{formatted.primary}</span>
      {formatted.secondary && <span className="text-fg-subtle"> - {formatted.secondary}</span>}
    </span>
  );
}

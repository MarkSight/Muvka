/**
 * 骨架 / 策略文档任务结束后的工作区查询刷新。
 *
 * owner：`["workspace", projectId, kind]` 查询的任务驱动失效逻辑；`WorkspaceTabs`（漫剧等非买量场景的
 * Script 页）与 `PromoPlanningFlow`（买量场景）共用，两处不得各写一份。
 * 数据通道：订阅 `tasksQueryKey(projectId)` 的任务列表，有活动任务时 1.5 秒轮询，否则不轮询。
 * 边界：只失效查询，不读写文档内容；不改 `polling.ts`。
 */
import { api } from "@/lib/api";
import { type TaskRow, tasksQueryKey } from "@/lib/client/taskQueueStore";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

/** 本模块关心的任务行字段：`TaskRow` 的子集，便于测试直接构造。 */
export interface WorkspaceTaskRow {
  id: string;
  type: string;
  state: string;
  payload?: Record<string, unknown>;
}

const WORKSPACE_TARGETS = ["skeleton", "strategy"] as const;
type WorkspaceTarget = (typeof WORKSPACE_TARGETS)[number];

function workspaceTarget(task: WorkspaceTaskRow): WorkspaceTarget | null {
  if (task.type !== "creative_document_generation") return null;
  const target = task.payload?.target;
  return WORKSPACE_TARGETS.find((kind) => kind === target) ?? null;
}

/**
 * 相对上一轮活动任务集合，这一轮有哪些文档目标的任务离开了活动态（成功、失败、取消或消失）。
 *
 * `activeIds` 存给下一轮比较；首轮没有上一份集合时不会误报历史任务。
 */
export function diffWorkspaceDocumentTasks(
  previousActiveIds: ReadonlySet<string>,
  tasks: readonly WorkspaceTaskRow[],
): { finishedTargets: WorkspaceTarget[]; activeIds: Set<string> } {
  const activeIds = new Set<string>();
  const targetById = new Map<string, WorkspaceTarget>();
  for (const task of tasks) {
    const target = workspaceTarget(task);
    if (!target) continue;
    targetById.set(task.id, target);
    if (task.state === "pending" || task.state === "running") activeIds.add(task.id);
  }
  const finished = new Set<WorkspaceTarget>();
  for (const id of previousActiveIds) {
    if (activeIds.has(id)) continue;
    // 任务已从列表消失时查不到目标，保守地两份文档都刷新。
    const target = targetById.get(id);
    if (target) finished.add(target);
    else for (const kind of WORKSPACE_TARGETS) finished.add(kind);
  }
  return { finishedTargets: [...finished], activeIds };
}

/** 订阅任务查询，骨架 / 策略任务结束时失效对应的 `["workspace", projectId, kind]`。 */
export function useWorkspaceTaskRefresh(projectId: string): void {
  const queryClient = useQueryClient();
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
  const activeIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const diff = diffWorkspaceDocumentTasks(activeIds.current, tasks.data?.tasks ?? []);
    activeIds.current = diff.activeIds;
    for (const kind of diff.finishedTargets) {
      void queryClient.invalidateQueries({ queryKey: ["workspace", projectId, kind] });
    }
  }, [tasks.data, queryClient, projectId]);
}

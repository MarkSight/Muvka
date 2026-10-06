/**
 * 项目变更 SSE 的前端订阅者：把服务端推来的 `project_changes` 变成一次缓存失效。
 *
 * 数据通道：`context.ts` 的任务观察者 → `publishProjectChanges` → `/api/projects/<id>/changes/stream`
 * → 本组件 → `invalidateProjectChanges`。本组件不渲染任何东西（返回 null），只挂在项目布局里。
 * 时序与补齐：服务端只做进程内实时通知，不持久化、不补发，所以断线期间的事件会丢；浏览器
 * EventSource 自己重连，`onerror` 时这里按 `tasks` 域补一次全量失效，页面据此重新拉取。
 * 不变量：卸载必须 `close()`，否则每个挂载过的项目都会留一条连接。
 */
"use client";

import { keepStreamWhileVisible } from "@/lib/client/projectStreamVisibility";
import type { ProjectChange } from "@markartland/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { invalidateProjectChanges } from "./projectChangeInvalidation";

/**
 * 订阅本项目的变更事件并触发缓存失效。
 *
 * `projectId` 变化时重建订阅（effect 依赖它，旧连接在清理里关掉）。失效本身幂等：重复事件、
 * 重复失效不会造成重复请求，React Query 会把同一批失效合并掉。
 */
export function ProjectChangeSubscriber({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();

  useEffect(() => {
    let pendingChanges: ProjectChange[] = [];
    let flushScheduled = false;

    const flush = () => {
      flushScheduled = false;
      if (pendingChanges.length === 0) return;
      const batch = pendingChanges;
      pendingChanges = [];
      invalidateProjectChanges(queryClient, projectId, batch);
    };

    const backfill = () => {
      // 断线 / 隐藏断流期间的事件不会补发，按 tasks 域失效一次把状态补齐。
      invalidateProjectChanges(queryClient, projectId, [{ domain: "tasks", projectId }]);
    };

    // 页面隐藏超过宽限期会断流，避免多标签页占满同源 6 连接；重新可见时重连并补一次失效。
    return keepStreamWhileVisible({
      open: () => {
        const source = new EventSource(`/api/projects/${projectId}/changes/stream`);
        source.addEventListener("project_changes", (event) => {
          const changes = parseProjectChanges(event);
          if (!changes) return;
          pendingChanges.push(...changes);
          // 微任务级去抖：一轮同步里连续到达的事件合并成一次失效。
          if (!flushScheduled) {
            flushScheduled = true;
            queueMicrotask(flush);
          }
        });
        // 自动重连由 EventSource 负责。
        source.onerror = backfill;
        return source;
      },
      onReconnect: backfill,
    });
  }, [projectId, queryClient]);

  return null;
}

/**
 * 解析 `project_changes` 事件载荷。
 *
 * 返回 null 表示这条事件整体不可用（不是 `MessageEvent`、载荷不是字符串或不是 JSON），
 * 调用方应丢弃；载荷合法但 `changes` 不是数组时同样返回 null。逐条丢弃 domain/projectId
 * 缺失的项，其余照常返回——服务端与本组件可能不同版本，不能因为一项畸形就丢掉整批。
 */
function parseProjectChanges(event: Event): ProjectChange[] | null {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return null;
  try {
    const parsed = JSON.parse(event.data) as { changes?: unknown };
    if (!Array.isArray(parsed.changes)) return null;
    return parsed.changes.filter((change): change is ProjectChange => isProjectChange(change));
  } catch {
    return null;
  }
}

/** 结构校验：只要求 `domain` 与 `projectId` 是字符串，其余字段由消费方按需读取。 */
function isProjectChange(value: unknown): value is ProjectChange {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<ProjectChange>;
  return typeof item.domain === "string" && typeof item.projectId === "string";
}

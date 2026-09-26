"use client";

/**
 * 连接状态灯：一排小圆点，报告 text / image / video / tts 四类 provider 是否可达。
 *
 * 数据通道：`/api/status/connections`（带 `projectId` 时按项目解析默认模型）与 `["tasks", projectId]`
 * 任务查询；忙闲信号另有 `lib/client/activity` 的外部 store。任务轮询的 owner 就是本组件——项目布局与
 * 创建首页外壳都用它显示进度，别处不再另开轮询。
 * 边界：连接态到文案/颜色的映射归 `lib/client/connectionIndicators`；本组件只展示接口结果，不探测
 * provider、也不判断可用性。
 * 状态集合：未配置（灰）、`connected`（绿）、`disconnected`（红）、`unknown`（黄）；有任务在跑时圆点
 * 旋转。没有 loading / error 分支，取不到数据就按未配置显示。
 * 响应式：不自己分档；标签带 `data-rail-collapsible`，折叠侧栏按这个标记收起文字。
 * 动画：忙态用 HTML 元素的 `animate-spin`（transform 旋转）。注意这里是 `prefers-reduced-motion` 的
 * 已知例外——`globals.css` 的降级规则只关了侧栏过渡与校验提示，没覆盖这个动画，而静态圆点无法区分
 * 忙/闲。
 * 历史：原为项目工作区侧栏的连接点，2026-09-13 首页顶栏复用同一实现，没有第二套。
 */

import { api } from "@/lib/api";
import { activitySnapshot, isActivityBusy, subscribeActivity } from "@/lib/client/activity";
import { busyKindsFromTasks, connectionEntries } from "@/lib/client/connectionIndicators";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";

interface ConnectionStatus {
  providerName: string;
  state: "connected" | "disconnected" | "unknown";
}

/**
 * 单个状态点：忙时旋转的圆环，闲时静态圆点。
 *
 * `busy` 由调用方按「有 pending/running 任务或有本地活动」合成；忙态在形状上也与静态点不同，
 * 因此保留旋转动画，`prefers-reduced-motion` 下未降级，理由见文件头。
 */
function ConnectionDot({ busy, color }: { busy: boolean; color: string }) {
  return busy ? (
    <span className="inline-block h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-2 border-status-success/30 border-t-status-success" />
  ) : (
    <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${color}`} />
  );
}

/** 状态灯的入参：`projectId` 决定是否拉任务，`className` 给外层容器补布局类。 */
export interface ConnectionStatusLightProps {
  /** 用它解析默认模型并按项目拉任务；创建首页这类没有当前项目的场景不传，此时不拉任务。 */
  projectId?: string;
  className?: string;
}

/**
 * 顶部/侧栏的连接状态灯：把四类 provider 的状态与忙闲合成一排圆点。
 *
 * 轮询节奏随负载变：有本地活动或任务在跑时连接查询 12s、任务查询 1.5s，空闲时退到 30s / 15s。
 * `projectId` 缺省时不发任务请求，只显示连接状态。
 */
export function ConnectionStatusLight({ projectId, className }: ConnectionStatusLightProps) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const activity = useSyncExternalStore(subscribeActivity, activitySnapshot, activitySnapshot);
  // 本地活动指「请求已发出但任务行还没落库」的窗口期，此时也得显示忙。
  const hasLocalActivity = Object.values(activity).some((count) => count > 0);
  const status = useQuery({
    queryKey: ["connections", projectId ?? null],
    queryFn: () =>
      api<{ connections: Record<string, ConnectionStatus | null> }>(
        projectId ? `/api/status/connections?projectId=${projectId}` : "/api/status/connections",
      ),
    // 有本地活动时缩短间隔，尽快看到状态变化。
    refetchInterval: hasLocalActivity ? 12000 : 30000,
  });
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () =>
      api<{ tasks: { type: string; state: string }[] }>(`/api/projects/${projectId}/tasks`),
    enabled: !!projectId,
    // 有活动任务时用秒级轮询紧盯，空闲时放宽；`hasLocalActivity` 覆盖任务行尚未出现的空窗。
    refetchInterval: (query) =>
      busyKindsFromTasks(query.state.data?.tasks ?? []).size > 0 || hasLocalActivity ? 1500 : 15000,
  });
  // activity 只是「有变化」的信号本身，不进依赖计算；每次变化都要重取任务，才能及时反映忙闲。
  // biome-ignore lint/correctness/useExhaustiveDependencies: activity intentionally triggers the effect without being read.
  useEffect(() => {
    if (projectId) invalidateTasksQuery(queryClient, projectId);
  }, [activity, projectId, queryClient]);
  const busyKinds = busyKindsFromTasks(tasks.data?.tasks ?? []);

  return (
    <div className={`flex flex-wrap items-center gap-2 ${className ?? ""}`}>
      {connectionEntries(locale, t).map(({ key, label }) => {
        const conn = status.data?.connections[key] ?? null;
        // 忙 = 该 kind 有活动任务，或本地已有在途请求（任务行还没落库）。
        const busy = busyKinds.has(key) || isActivityBusy(key);
        // 颜色四级回落：接口没返回这个 kind 就用最浅的灰，表示未配置。
        const color =
          conn?.state === "connected"
            ? "bg-status-success"
            : conn?.state === "disconnected"
              ? "bg-status-danger"
              : conn?.state === "unknown"
                ? "bg-status-warning"
                : "bg-fg-subtle";
        const title = conn
          ? `${label}: ${conn.providerName} — ${
              conn.state === "connected"
                ? t.connected
                : conn.state === "disconnected"
                  ? t.disconnected
                  : "?"
            }`
          : `${label}: ${t.notConfigured}`;
        return (
          <span key={key} className="flex items-center gap-1" title={title}>
            <ConnectionDot busy={busy} color={color} />
            <span
              className="whitespace-nowrap text-10 text-fg-muted truncate max-w-[100px]"
              data-rail-collapsible
            >
              {label}
            </span>
          </span>
        );
      })}
    </div>
  );
}

/**
 * 「Agent 面板现在处在哪个页面」这一上下文的 owner：路由解析 + 页面局部的补充字段。
 *
 * 数据通道：`usePathname` → 本 Provider → `AgentChatPanel`（`useAgentSurfaceContext`）→
 * 每一轮聊天的请求体 `context`；生产页一类页面用 `useAgentSurfaceOverrides` 补上页签与集 id。
 * 不变量：stage 从 `/p/<项目 id>/<阶段>` 的第二段解析，解析不出写 `"unknown"`，不抛错；
 * 路由一变，页面覆盖立即清空（覆盖属于某个页签，跟着旧页面走会送错上下文）。
 * 被 `agentContextContract.test.ts` 按源码文本扫描：必须保留 pathname 解析、Provider 导出与
 * 阶段兜底为未知的写法。
 */
"use client";

import { usePathname } from "next/navigation";
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { AgentSurfaceContext } from "./AgentConversation";

type AgentSurfaceContextValue = {
  context: AgentSurfaceContext;
  setOverrides: (next: Partial<AgentSurfaceContext>) => void;
};

/** null 表示没有 Provider：消费方按「未知阶段」降级，而不是报错。 */
const Context = createContext<AgentSurfaceContextValue | null>(null);

/**
 * 为子树提供当前页面上下文。
 *
 * 覆盖字段是部分对象，合并时 `stage` / `route` 以覆盖值为准、缺失时回退路由解析值，
 * 这样页面只补自己知道的部分也不会把 stage 抹掉。项目切换由 `projectId` 参与路由解析兜底。
 */
export function AgentSurfaceProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [overrides, setRawOverrides] = useState<Partial<AgentSurfaceContext>>({});
  const stage = pathname.split(`/p/${projectId}/`)[1]?.split("/")[0];
  const routeContext = useMemo<AgentSurfaceContext>(
    () => ({
      stage: stage ?? "unknown",
      route: pathname,
    }),
    [pathname, stage],
  );

  // 导航换了路由就把页面专属覆盖清掉：覆盖描述的是「当前页签/当前集」，留着会送错上下文。
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname intentionally triggers the reset without being read.
  useEffect(() => {
    setRawOverrides({});
  }, [pathname]);

  const setOverrides = useCallback((next: Partial<AgentSurfaceContext>) => {
    setRawOverrides(next);
  }, []);

  const value = useMemo<AgentSurfaceContextValue>(
    () => ({
      context: {
        ...routeContext,
        ...overrides,
        stage: overrides.stage ?? routeContext.stage,
        route: overrides.route ?? routeContext.route,
      },
      setOverrides,
    }),
    [routeContext, overrides, setOverrides],
  );

  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/**
 * 读当前页面上下文。
 *
 * 没有 Provider（组件被单独渲染或用于测试）时返回 `{ stage: "unknown" }`，调用方不需要判空。
 */
export function useAgentSurfaceContext(): AgentSurfaceContext {
  const value = useContext(Context);
  if (!value) return { stage: "unknown" };
  return value.context;
}

/**
 * 页面声明自己这一屏的上下文覆盖，挂载时写入、卸载时清空。
 *
 * 调用方必须传稳定的对象（生产页用 `useMemo`）：`next` 在依赖里，每次渲染都给新字面量会让
 * effect 反复重设覆盖并多渲染一轮。
 */
export function useAgentSurfaceOverrides(next: Partial<AgentSurfaceContext>): void {
  const value = useContext(Context);
  const setOverrides = value?.setOverrides;
  useEffect(() => {
    if (!setOverrides) return;
    setOverrides(next);
    return () => setOverrides({});
  }, [setOverrides, next]);
}

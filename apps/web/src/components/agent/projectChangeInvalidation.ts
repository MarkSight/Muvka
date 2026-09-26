/**
 * 把「项目里发生了哪些变更」翻译成 React Query 的失效动作，供 Agent 流与项目变更 SSE 共用。
 *
 * 数据通道：`data-sync` 数据块 / `project_changes` 事件 → 本模块 → React Query 缓存 → 各页面的
 * query 重新拉取。数据库仍是事实来源，这里只是让屏幕上的数据跟上。
 * 边界：只失效、不写库、不拉取；`QueryClientLike` 按结构声明，测试可以传一个只记录调用的假 client。
 */
import type { ProjectChange } from "@markartland/shared";

interface QueryLike {
  queryKey: readonly unknown[];
}

type QueryClientLike = {
  invalidateQueries(input: {
    queryKey?: unknown[];
    predicate?: (query: QueryLike) => boolean;
  }): unknown;
};

/**
 * 刷新所有可能反映了这次写入的屏幕视图。
 *
 * 这里原来是把每个变更 `domain` 映射到具体 queryKey，那张表会悄悄和页面脱钩：新加的键
 * （比如 `canvas-*`）没人补进去，那些页面就不实时更新；变更没带 domain 时只刷新 `overview`，
 * 真正的内容照旧是旧的。表现出的 bug 就是：Agent 说数据已写好，界面却要离开再回来才变。
 *
 * 现在改成失效该项目下的全部 query。React Query 默认 `refetchType: "active"`，只重取有活动
 * 观察者的 query——也就是当前可见页面加 Agent 面板，只是一两个请求，不会引发重取风暴；非活动的
 * query 只被标记为过期，等其页面下次挂载时再取（见 AppProviders 的 `refetchOnMount`）。
 * 这样没有页面会被漏掉，新增页面也不必来这里登记。
 *
 * Agent 聊天自己的 query 不在这轮批量失效里：它们跟着聊天流生命周期走（onFinish / 停止），
 * 流中途后台重取会干扰它。`agent_history` 变更仍然显式处理，好让新会话标题和会话列表立刻更新。
 *
 * 副作用：只调用 `queryClient.invalidateQueries`；可重复调用，重复失效不会造成额外请求。
 */
export function invalidateProjectChanges(
  queryClient: QueryClientLike,
  projectId: string,
  changes?: ProjectChange[],
): void {
  // usage 的 key 不带项目（全局统计），但它统计的就是本项目干的活，所以单独失效。
  queryClient.invalidateQueries({ queryKey: ["usage"] });

  queryClient.invalidateQueries({
    predicate: (query) =>
      isProjectScoped(query.queryKey, projectId) && !isAgentChatKey(query.queryKey),
  });

  if (
    changes?.some((change) => change.domain === "agent_history" && change.projectId === projectId)
  ) {
    queryClient.invalidateQueries({ queryKey: ["agent-history", projectId] });
    queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
  }
}

/** queryKey 里出现该项目 id 即算这个项目的数据（绝大多数键的第二段就是 projectId）。 */
function isProjectScoped(queryKey: readonly unknown[], projectId: string): boolean {
  return queryKey.includes(projectId);
}

/** Agent 聊天自己的两类键，交给聊天生命周期管，不参与全项目失效。 */
function isAgentChatKey(queryKey: readonly unknown[]): boolean {
  const head = queryKey[0];
  return head === "agent-history" || head === "agent-conversations";
}

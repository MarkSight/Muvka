/**
 * 项目变更 → query 失效的回归守卫：一次变更要刷新该项目全部页面的 query，且不碰别的项目。
 *
 * 为什么用假的 QueryClient：失效只产生调用，用只记录调用的假 client 就能断言「哪些键被失效」，比真起
 * React Query 轻。`wouldInvalidate` 同时看显式 key 与 predicate，所以现在的整项目批量失效写法也能被断言，
 * 新增页面不必来测试里登记。
 * 原始失败：旧的 domain→queryKey 映射表与页面脱钩——`canvas-*` 没人补进去、变更不带 domain 时只刷新
 * `overview`，表现为 Agent 说数据已写好而界面要离开再回来才变；见 `projectChangeInvalidation.ts` 文件头。
 * 守护的契约：项目内全部 query 失效；`usage` 全局键单独失效；agent 自己的两类键不参与这轮失效，只有
 * `agent_history` 变更才显式刷新会话列表；别的项目不受影响。
 * 来源：`docs/reference/regression-test-audit-2026-07-07.md` 第 151 条。
 */
import { describe, expect, it, vi } from "vitest";
import { invalidateProjectChanges } from "./projectChangeInvalidation";

interface QueryLike {
  queryKey: unknown[];
}

/**
 * 记录显式 queryKey 失效，并把 predicate 暴露出来，让用例能问「这个页面的 query 会不会被失效」——
 * 不会脱钩的批量失效正是靠 predicate 刷新屏幕上的数据。
 */
function makeQueryClient() {
  const explicitKeys: unknown[][] = [];
  const predicates: ((query: QueryLike) => boolean)[] = [];
  const queryClient = {
    invalidateQueries: vi.fn(
      (input: { queryKey?: unknown[]; predicate?: (query: QueryLike) => boolean }) => {
        if (input.queryKey) explicitKeys.push(input.queryKey);
        if (input.predicate) predicates.push(input.predicate);
      },
    ),
  };
  const wouldInvalidate = (queryKey: unknown[]) =>
    explicitKeys.some((key) => JSON.stringify(key) === JSON.stringify(queryKey)) ||
    predicates.some((predicate) => predicate({ queryKey }));
  return { queryClient, explicitKeys, wouldInvalidate };
}

describe("project change invalidation", () => {
  it("regression: a tasks-only event refreshes every project-scoped page query", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", [{ domain: "tasks", projectId: "p1" }]);

    // 制作页。
    expect(wouldInvalidate(["episode-storyboard-table", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["episode-assets", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["episode-tracks", "p1", "ep1"])).toBe(true);
    // 画布页：这些键从不在旧的 domain 映射表里，以前不实时刷新；现在由批量失效覆盖。
    expect(wouldInvalidate(["canvas-storyboards", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["canvas-assets", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["canvas-tracks", "p1", "ep1"])).toBe(true);
    // 总览 / 分集 / 小说页。
    expect(wouldInvalidate(["overview", "p1"])).toBe(true);
    expect(wouldInvalidate(["episodes", "p1"])).toBe(true);
    expect(wouldInvalidate(["chapters", "p1"])).toBe(true);
  });

  it("refreshes the visible page even when no specific changes are provided", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", undefined);

    expect(wouldInvalidate(["episode-storyboard-table", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["overview", "p1"])).toBe(true);
  });

  it("always invalidates the global usage query", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", []);

    expect(wouldInvalidate(["usage"])).toBe(true);
  });

  it("does not sweep another project's queries", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", []);

    expect(wouldInvalidate(["overview", "p2"])).toBe(false);
    expect(wouldInvalidate(["episode-assets", "p2", "ep1"])).toBe(false);
  });

  it("leaves the agent chat's own queries to the chat lifecycle", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    // 普通内容变更不得打扰正在进行中的流的 query。
    invalidateProjectChanges(queryClient, "p1", [{ domain: "storyboards", projectId: "p1" }]);

    expect(wouldInvalidate(["agent-history", "p1", "active"])).toBe(false);
    expect(wouldInvalidate(["agent-conversations", "p1"])).toBe(false);
  });

  it("refreshes the conversation list when agent_history changes", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", [{ domain: "agent_history", projectId: "p1" }]);

    expect(wouldInvalidate(["agent-history", "p1"])).toBe(true);
    expect(wouldInvalidate(["agent-conversations", "p1"])).toBe(true);
  });
});

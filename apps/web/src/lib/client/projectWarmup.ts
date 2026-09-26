/**
 * 项目工作区的预热目标清单：悬停导航时预热主查询，进项目后错峰预热各 stage 的常用查询。
 *
 * 数据通道：场景注册表的 stage 列表 → 本模块 → `/p/[projectId]/layout.tsx`，由它用
 * `queryClient.prefetchQuery` 与 `router.prefetch` 执行。
 * 边界：只声明「预热什么」，不发请求也不设超时；预热失败不影响主流程——它只是提前填缓存，
 * 页面自己的查询照常发起，失败也不报错。
 * 不变量：
 *   1. `api` 目标的 `queryKey` 必须与页面查询用的 key 完全一致，否则预热写进另一个缓存条目，
 *      等于白跑。
 *   2. `cacheRole` 取 `page` 的是该 stage 首屏要用的主查询，悬停只预热它；取 `summary` 的是列表页
 *      用的轻量投影（URL 带 `view=summary`）；取 `global` 的是跨项目的全局数据。
 *   3. 被 `app/p/[projectId]/progressiveLoading.test.ts` 按源码文本扫描：源码必须保留
 *      `view=summary` 与 `cacheRole: "summary"` 两处字面量，改结构时别顺手删掉。
 * 顺序：`projectWarmupTargets` 按传入的 stage 顺序输出，每个 stage 先 route 后 api，最后追加全局数据；
 * 同一 `type:url` 只保留首次出现的一条。调用方的错峰间隔以毫秒计。
 */

import { tasksQueryKey } from "./taskQueueStore";

/** 一条预热目标：路由预热走 `router.prefetch`，数据预热走 `queryClient.prefetchQuery`。 */
export type ProjectWarmupTarget =
  /** 路由预热；`url` 是宿主相对路径 `/p/<projectId>/<stageId>`。 */
  | { type: "route"; url: string }
  /** 数据预热：`queryKey` 必须与页面查询一致，`cacheRole` 标记该 key 的角色（见文件头不变量 2）。 */
  | {
      queryKey: readonly unknown[];
      type: "api";
      url: string;
      cacheRole?: "page" | "summary" | "global";
    };

/** 各 stage 的主查询与摘要查询；stage id 取自场景注册表，认不出的 stage 会被跳过。 */
const STAGE_API_TARGETS: Record<string, (projectId: string) => ProjectWarmupTarget[]> = {
  canvas: (p) => [
    {
      type: "api",
      cacheRole: "page",
      queryKey: ["episodes", p],
      url: `/api/projects/${p}/episodes`,
    },
    {
      type: "api",
      cacheRole: "summary",
      queryKey: ["assets-summary", p],
      url: `/api/projects/${p}/assets?view=summary`,
    },
    {
      type: "api",
      cacheRole: "summary",
      queryKey: ["tracks-summary", p],
      url: `/api/projects/${p}/tracks?view=summary`,
    },
  ],
  production: (p) => [
    {
      type: "api",
      cacheRole: "page",
      queryKey: ["episodes", p],
      url: `/api/projects/${p}/episodes`,
    },
    {
      type: "api",
      cacheRole: "summary",
      queryKey: ["assets-summary", p],
      url: `/api/projects/${p}/assets?view=summary`,
    },
  ],
  assets: (p) => [
    { type: "api", cacheRole: "page", queryKey: ["assets", p], url: `/api/projects/${p}/assets` },
  ],
  novel: (p) => [
    {
      type: "api",
      cacheRole: "summary",
      queryKey: ["chapters-summary", p],
      url: `/api/projects/${p}/chapters?view=summary`,
    },
    {
      type: "api",
      cacheRole: "page",
      queryKey: ["bible", p],
      url: `/api/projects/${p}/novel/bible`,
    },
  ],
  tasks: (p) => [
    { type: "api", cacheRole: "page", queryKey: tasksQueryKey(p), url: `/api/projects/${p}/tasks` },
  ],
  agent: (p) => [
    {
      type: "api",
      cacheRole: "page",
      queryKey: ["overview", p],
      url: `/api/projects/${p}/overview`,
    },
  ],
  skills: () => [{ type: "api", cacheRole: "page", queryKey: ["skills"], url: "/api/skills" }],
};

/**
 * 取某个 stage 的主查询（第一条 `cacheRole: "page"`），供悬停 / 聚焦导航时预热。
 *
 * 未知 stage 或该 stage 没有主查询时返回 null，调用方据此不发请求。
 */
export function projectStagePrimaryWarmupTarget(
  projectId: string,
  stageId: string,
): Extract<ProjectWarmupTarget, { type: "api" }> | null {
  return (
    STAGE_API_TARGETS[stageId]?.(projectId).find(
      (target): target is Extract<ProjectWarmupTarget, { type: "api" }> =>
        target.type === "api" && target.cacheRole === "page",
    ) ?? null
  );
}

/**
 * 生成一次进项目要预热的全部目标：各 stage 的路由与查询，加上跨项目的连接状态。
 *
 * 去重键是 `${type}:${url}`，先出现的先保留，所以调用方传入的 stage 顺序决定预热先后。
 * 返回的顺序就是执行顺序，调用方按它错峰（毫秒级间隔）派发定时器。
 */
export function projectWarmupTargets(projectId: string, stageIds: string[]): ProjectWarmupTarget[] {
  const targets: ProjectWarmupTarget[] = [];
  const seen = new Set<string>();
  const add = (target: ProjectWarmupTarget) => {
    const key = `${target.type}:${target.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(target);
  };

  for (const stageId of stageIds) {
    add({ type: "route", url: `/p/${projectId}/${stageId}` });
    for (const target of STAGE_API_TARGETS[stageId]?.(projectId) ?? []) add(target);
  }
  add({
    type: "api",
    cacheRole: "global",
    queryKey: ["connections"],
    url: "/api/status/connections",
  });
  return targets;
}

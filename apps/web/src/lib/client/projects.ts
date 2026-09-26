/**
 * 项目摘要的客户端唯一 owner：列表查询、缓存键与失效、跨页入口意图。
 *
 * 读 `/api/projects` 的消费方都走同一个缓存键，首页货架与 `/projects` 列表因此天然一致；
 * 写操作（新建、回收、恢复）统一经 `invalidateProjectSummaries` 失效，页面里不得再手写
 * `["projects"]`。`projectType` 是场景 id，展示时经场景注册表转成显示名，不直接露出原值。
 * 相关决定见 `docs/designs/2026-09-13-首页规范与owner回归.md`（D-007、D-008、D-016）。
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { scenarioDisplayName } from "@/lib/scenarios/display";
import { DEFAULT_ENTRY_STAGE_ID, getScenario } from "@/lib/scenarios/registry";

// ── DTO：对齐 /api/projects 的返回项 ──────────────────────────────────────────────

/** `/api/projects` 列表里的一行项目。 */
export interface ProjectSummaryDto {
  id: string;
  name: string;
  intro: string;
  /** 场景 id（如 `comic_drama`），展示前经 {@link projectTypeDisplayName} 投影。 */
  projectType: string;
  genre: string;
  artStyle: string;
  /** 集数，单位集。 */
  episodeCount: number;
  /** 单集时长，单位秒。 */
  episodeDurationSec: number;
  /** 画幅（如 `16:9`）。 */
  videoRatio: string;
  /** 图片质量档位。 */
  imageQuality: string;
  /** 0 表示未删除；非 0 是删除时间（epoch 毫秒），这类项目归入 `trashedProjects`。 */
  deletedAt: number;
  /** 最近更新时间，epoch 毫秒。 */
  updatedAt: number;
}

/** `GET /api/projects` 的返回体：在用项目与回收站项目按 `deletedAt` 拆开。 */
export interface ProjectListResponse {
  projects: ProjectSummaryDto[];
  trashedProjects: ProjectSummaryDto[];
}

// ── 缓存键：项目列表的唯一身份 ──────────────────────────────────────────────────────────

/** 项目列表的缓存键；读列表的地方共用它，全仓只此一处定义。 */
export const projectSummariesKey = ["projects"] as const;

// ── 查询 options 工厂 ──────────────────────────────────────────────────────────

/** 项目列表的查询 options；`queryOwnership.test.ts` 要求所有消费方共用它，不各写一份 key。 */
export function projectSummariesQueryOptions() {
  return {
    queryKey: projectSummariesKey,
    queryFn: () => api<ProjectListResponse>("/api/projects"),
  } as const;
}

// ── 跨页导航意图（D-008） ──────────────────────────────────────────────────────────

/** 打开项目列表页时想做的事：普通浏览、带词搜索、展开新建表单。 */
export type ProjectListMode = "browse" | "search" | "create";

/**
 * 拼项目列表页的路径，带上要执行的意图。
 *
 * - `browse` → `/projects`（普通列表）
 * - `search` → `/projects?q=<query>`（带搜索词并聚焦搜索）
 * - `create` → `/projects?create=1`（展开新建表单）
 *
 * 搜索词按 200 字符截断，与 {@link parseProjectListIntent} 的归一化一致，所以
 * `parseProjectListIntent(projectListHref(intent))` 能原样往返。
 */
export function projectListHref(options: {
  mode: ProjectListMode;
  query?: string;
}): string {
  const { mode, query } = options;

  switch (mode) {
    case "browse":
      return "/projects";
    case "search": {
      const q = (query ?? "").trim().slice(0, 200);
      const params = new URLSearchParams(q ? { q } : { search: "1" });
      return `/projects?${params.toString()}`;
    }
    case "create":
      return "/projects?create=1";
  }
}

/**
 * 从项目列表页 URL 解析出的意图（D-008 的消费侧）。
 *
 * `mode` 与 `ProjectListMode` 同域；`query` 是归一化后的搜索词（去空白、最多 200 字符——
 * 与 `projectListHref` 用同一套归一化，两边才往返得上）。
 */
export interface ProjectListIntent {
  mode: ProjectListMode;
  query: string;
}

/**
 * 从 URL search 串解析项目列表页意图。
 *
 * - `?create=1` → `{ mode: "create" }`，展开新建表单
 * - `?q=<text>` → `{ mode: "search", query: <text> }`，过滤并聚焦搜索
 * - `?search=1` → `{ mode: "search", query: "" }`，只聚焦搜索
 * - 其余 → `{ mode: "browse", query: "" }`
 *
 * 带不带前导 `?` 都接受。两种情况同时出现时 `create` 优先，但仍返回 `query`，
 * 让表单和过滤器看到同一个词。
 */
export function parseProjectListIntent(search: string): ProjectListIntent {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const query = (params.get("q") ?? "").trim().slice(0, 200);
  if (params.get("create") === "1") return { mode: "create", query };
  if (query.length > 0 || params.get("search") === "1") return { mode: "search", query };
  return { mode: "browse", query: "" };
}

// ── 场景显示名（D-016） ───────────────────────────────────────────────────────────

/**
 * 把项目的场景 id 转成可展示的名称，未知 id 由注册表回落到默认组合。
 *
 * `projectType` 是场景 id，**不得**当原始文本直接显示；这里经场景注册表投影，
 * 传了字典 `t` 就走本地化名称，没传则用场景自带名称。
 *
 * @param projectType 原始场景 id（如 `"comic_drama"`）。
 * @param t 可选的 i18n 字典，用于本地化查找。
 */
export function projectTypeDisplayName(
  projectType: string,
  t?: Record<string, string | undefined>,
): string {
  const scenario = getScenario(projectType);
  if (t) {
    return scenarioDisplayName(scenario, t);
  }
  return scenario.name;
}

// ── 项目入口路由（单一 owner） ───────────────────────────────────────────────────────

/**
 * 拼进入项目的落地路径：`/p/<projectId>/<entryStage>`。
 *
 * 入口 stage 取场景注册表的 `entryStageId`，已删除或未知场景回落到 `DEFAULT_ENTRY_STAGE_ID`，
 * 与 `/projects` 列表的口径一致。首页货架、项目卡片、新建后的跳转都从这里取，避免三处对
 * 「点进去去哪」有不同答案。
 *
 * 两段路径都做 URL 编码：项目 id 或场景 id 带保留字符时不得跑出自己那一段。
 */
export function projectEntryHref(projectId: string, projectType: string): string {
  const scenario = getScenario(projectType);
  const stage =
    scenario.entryStageId && scenario.entryStageId.trim() !== ""
      ? scenario.entryStageId
      : DEFAULT_ENTRY_STAGE_ID;
  return `/p/${encodeURIComponent(projectId)}/${encodeURIComponent(stage)}`;
}

// ── React hook 订阅 ──────────────────────────────────────────────────────────

/** 订阅项目列表；key 固定为 `projectSummariesKey`，与 `invalidateProjectSummaries` 对应。 */
export function useProjectSummaries() {
  return useQuery(projectSummariesQueryOptions());
}

// ── mutation 失效 ────────────────────────────────────────────────────────────

/** 新建、回收、恢复项目后调用；是列表唯一的失效入口，页面不得手写同样的 key。 */
export function invalidateProjectSummaries(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: projectSummariesKey });
}

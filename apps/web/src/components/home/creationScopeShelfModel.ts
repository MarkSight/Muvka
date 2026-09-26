/**
 * 项目架（scope shelf）的纯逻辑层：把项目行整理成卡片列表与只读锁定 chip。
 *
 * 映射：入参是 shell 已剔除回收站行的 `ScopeShelfProject` 列表；`scopeShelfCards` 产出
 * 卡片数组（最多 `SCOPE_SHELF_MAX_PROJECT_CARDS` 张），`scopeChipContent` 产出已提交会话
 * 的 chip 内容。
 * 排序：`latestActivityAt` 降序，同值按 id 倒序；id 或 name 为空白的行为畸形数据直接丢弃，
 * 它们渲染不出来，也当不了 chip 文案。
 * 降级：不可访问的项目仍留在列表里显示为禁用卡片（带原因），但不算可选目标、也不参与
 * 范围校验；chip 对应的项目已从数据里消失时退回原始 projectId，不编造名字，也不隐藏
 * 会话锁定的范围。
 * 日期：`formatActivityDate` 输出与语言无关的 UTC `YYYY-MM-DD`；时间戳非法或为负返回空串。
 *
 * 不引入 React、不取数：`CreationScopeShelf` 只渲染；切换范围只发生在未提交会话，组件
 * 只上报选择，fork 语义由父级决定。
 */

import type { CreationScopeSelection } from "@markartland/shared";

/** 项目架上一张项目卡片所需的数据（由 shell 备好）。 */
export interface ScopeShelfProject {
  id: string;
  name: string;
  /**
   * 原始场景 id，卡片用它渲染场景标签并解析「进入项目」路由（`projectEntryHref`）。
   * 保留原始值，卡片就不必重复注册表的入口阶段解析。
   */
  projectType: string;
  /** 展示用场景名，已按当前语言本地化。 */
  sceneLabel: string;
  /** 最近活动时间，Unix 毫秒（UTC）；卡片只显示日期部分。 */
  latestActivityAt: number;
  /** 当前用户是否可访问；false 的卡片可见但不可选。 */
  accessible: boolean;
}

/** D-003：固定私有卡片旁最多放 4 张最近项目卡片。 */
export const SCOPE_SHELF_MAX_PROJECT_CARDS = 4;

/**
 * D-003：按最近活动时间倒序（id 做稳定兜底）。缺 id 或缺展示名的行属于畸形数据，
 * 直接丢掉——它们既渲染不出来，也当不了 chip 文案。
 */
export function orderRecentProjects(projects: readonly ScopeShelfProject[]): ScopeShelfProject[] {
  return projects
    .filter((project) => project.id.trim() !== "" && project.name.trim() !== "")
    .sort((a, b) => {
      if (a.latestActivityAt !== b.latestActivityAt) return b.latestActivityAt - a.latestActivityAt;
      if (a.id !== b.id) return a.id < b.id ? 1 : -1;
      return 0;
    });
}

/**
 * D-013：只有可访问的项目能作为范围。不可访问的行仍以禁用卡片显示（带原因），
 * 但不算可选目标，也不被当作可信的 chip 文案来源。
 */
export function accessibleProjects(projects: readonly ScopeShelfProject[]): ScopeShelfProject[] {
  return orderRecentProjects(projects).filter((project) => project.accessible);
}

/** 卡片列表：排序后的最近项目，截断到 D-003 的上限。 */
export function scopeShelfCards(
  projects: readonly ScopeShelfProject[],
  max: number = SCOPE_SHELF_MAX_PROJECT_CARDS,
): ScopeShelfProject[] {
  return orderRecentProjects(projects).slice(0, Math.max(0, max));
}

/**
 * D-004：私有范围永远允许；项目范围要求该项目既在架数据里、又可访问。
 * 切换范围只发生在未提交会话——组件只上报选择，fork 语义由父级决定。
 */
export function isSelectionPermitted(
  selection: CreationScopeSelection,
  projects: readonly ScopeShelfProject[],
): boolean {
  if (selection.kind === "private") return true;
  return accessibleProjects(projects).some((project) => project.id === selection.projectId);
}

/** 已提交会话只读 chip 的内容；项目名缺失时 `label` 退回 projectId。 */
export type ScopeChipContent =
  | { kind: "private" }
  | { kind: "project"; projectId: string; label: string };

/**
 * D-003：首次提交后项目架收成只读 chip，显示「私人创作」或项目名。
 * 若该项目行已从架数据里消失，回退成原始 projectId——chip 不编造名字，也不隐瞒
 * 会话锁定在哪个范围。
 */
export function scopeChipContent(
  selection: CreationScopeSelection,
  projects: readonly ScopeShelfProject[],
): ScopeChipContent {
  if (selection.kind === "private") return { kind: "private" };
  const row = orderRecentProjects(projects).find((project) => project.id === selection.projectId);
  return {
    kind: "project",
    projectId: selection.projectId,
    label: row?.name ?? selection.projectId,
  };
}

/**
 * 卡片「最近活动」行用的日期：与语言无关的 UTC `YYYY-MM-DD`。
 * 时间戳非有限值或为负时返回空串，由调用方的文案模板自行处理。
 */
export function formatActivityDate(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp < 0) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${date.getUTCFullYear()}-${month}-${day}`;
}

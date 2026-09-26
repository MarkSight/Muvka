/**
 * 创作首页左侧会话历史的数据与交互模型：排序、搜索、游标分页、重命名流程和抽屉互斥都在这里。
 *
 * 数据通道：`CreationHomeShell` 是唯一状态 owner，把服务端会话列表与用户操作传进来；本模块只做纯计算，
 * 不取数据、不读会话正文，`GET /api/creation/threads` 的地址也只由 `sessionThreadsUrl` 拼好交给 shell 发。
 * 边界：不写库；软删只影响显示（D-015），列表能否真的恢复以服务端为准。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-004、D-005、D-011、D-012、D-015）
 */

/** 左栏一行会话；`deletedAt` 非 0 的行只在展示层隐藏，数据仍在。 */
export interface SessionRailItem {
  /** 会话 id；与 `lastSubmittedAt` 一起构成 D-005 的稳定排序键。 */
  id: string;
  /** 展示标题；用户改过名之后不再被自动标题覆盖。 */
  title: string;
  /** 会话作用域；首次提交落库后不可变（D-004）。 */
  scopeKind: "private" | "project";
  /** 项目会话的项目 id；私人会话为 null。 */
  projectId: string | null;
  /** 最近一次有效提交时间，epoch 毫秒；排序主键。 */
  lastSubmittedAt: number;
  /** 软删时间，epoch 毫秒；0 表示未删。 */
  deletedAt: number;
  favorite: boolean;
}

/** 列表每页条数，也是 `sessionThreadsUrl` 的缺省 limit。 */
export const SESSION_LIST_PAGE_SIZE = 30;

/** 按 `lastSubmittedAt` 倒序，同刻按 id 倒序（D-005 的 `lastSubmittedAt,id` 降序）；返回新数组，不改入参。 */
export function sortSessions<T extends SessionRailItem>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.lastSubmittedAt !== b.lastSubmittedAt) return b.lastSubmittedAt - a.lastSubmittedAt;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return 0;
  });
}

/** 按展示标题做大小写不敏感的子串匹配；查询串去空白后为空时返回全部（副本）。 */
export function filterSessions<T extends SessionRailItem>(items: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter((item) => item.title.toLowerCase().includes(needle));
}

/**
 * 展示管线：先丢掉软删行（D-015 只隐藏会话），再套搜索，最后强制 D-005 顺序——父组件怎么合并分页，
 * 渲染出来的顺序都一样。
 */
export function visibleSessions<T extends SessionRailItem>(
  items: readonly T[],
  query: string,
): T[] {
  return sortSessions(filterSessions(items, query)).filter((item) => item.deletedAt === 0);
}

/**
 * 把一页游标结果并进已累积的列表，重复 id（两个参数里都算）直接丢弃，这样竞态或过期的分页响应
 * 不会渲染出两行相同的会话（D-005 分页与搜索竞态）。
 */
export function appendSessionPage<T extends { id: string }>(
  current: readonly T[],
  page: readonly T[],
): T[] {
  const seen = new Set(current.map((item) => item.id));
  const merged: T[] = [...current];
  for (const item of page) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

/** 拼 `GET /api/creation/threads` 的地址；`cursor`/`query` 为空时不带这两个参数。 */
export function sessionThreadsUrl(options: {
  cursor?: string | null;
  query?: string;
  limit?: number;
}): string {
  const params = new URLSearchParams();
  params.set("limit", String(options.limit ?? SESSION_LIST_PAGE_SIZE));
  const query = options.query?.trim();
  if (query) params.set("query", query);
  if (options.cursor) params.set("cursor", options.cursor);
  const queryString = params.toString();
  return `/api/creation/threads${queryString ? `?${queryString}` : ""}`;
}

/** 首页两个互斥抽屉：`history` 是会话历史，`assets` 是资产检查器。 */
export type DrawerId = "history" | "assets";

/** 两个抽屉的开合状态；只能经 `resolveExclusiveDrawer` 改写，组件不得各自 set。 */
export interface DrawerState {
  historyOpen: boolean;
  assetsOpen: boolean;
}

/** D-011 的抽屉互斥（<768 档）：打开一个就关掉另一个，关闭一个不会连带打开另一个。 */
export function resolveExclusiveDrawer(
  current: DrawerState,
  drawer: DrawerId,
  open: boolean,
): DrawerState {
  if (!open) {
    return drawer === "history"
      ? { ...current, historyOpen: false }
      : { ...current, assetsOpen: false };
  }
  return { historyOpen: drawer === "history", assetsOpen: drawer === "assets" };
}

/** 行内重命名的编辑态；`editingId` 为 null 表示没有行在编辑。 */
export interface RenameState {
  /** 正在编辑的会话 id；null = 没在编辑。 */
  editingId: string | null;
  /** 输入框里的草稿标题，提交前不落库。 */
  draftTitle: string;
}

/** 空闲态常量；多处用它判断「没有编辑」，不要各写一个字面量对象。 */
export const IDLE_RENAME: RenameState = { editingId: null, draftTitle: "" };

/** 进入某行的编辑态，草稿初值取该行当前标题；不改服务端。 */
export function startRename(state: RenameState, id: string, currentTitle: string): RenameState {
  return { editingId: id, draftTitle: currentTitle };
}

/** 更新草稿；不校验、不落库。 */
export function setRenameDraft(state: RenameState, draftTitle: string): RenameState {
  return { ...state, draftTitle };
}

/** 放弃编辑，回到空闲态。 */
export function cancelRename(): RenameState {
  return IDLE_RENAME;
}

/**
 * D-005：用户标题一旦存在就不得被静默覆盖，没改动的编辑也不该发 PATCH——空白草稿和未改动的草稿
 * 都返回 `submission: null` 并重置流程。
 *
 * `state` 恒为 `IDLE_RENAME`；要落库的改名在 `submission` 里。
 */
export function commitRename(
  state: RenameState,
  currentTitle: string,
): { state: RenameState; submission: { id: string; title: string } | null } {
  const id = state.editingId;
  if (!id) return { state: IDLE_RENAME, submission: null };
  const title = state.draftTitle.trim();
  if (!title || title === currentTitle) return { state: IDLE_RENAME, submission: null };
  return { state: IDLE_RENAME, submission: { id, title } };
}

/** D-005：项目会话的徽标取 projectId 末 4 位；私人会话（null）没有徽标。 */
export function projectBadgeTail(projectId: string | null): string | null {
  if (!projectId) return null;
  return projectId.slice(-4);
}

/*
 * 2026-09-12 浏览器实测修复（D-002/D-005 刷新恢复）：记住上次打开的会话。
 * 恢复仍以服务端会话列表为准，只持久化 thread id 并在下次进入时回填，不存任何请求内容。
 * storage 由调用方注入，模型保持纯函数、SSR 安全；读写都兜异常，隐私模式或配额不足时退化为
 * 「不恢复」，不抛错。
 */

/** 每用户一个键，沿用仓库扁平的 `mal_` 前缀习惯。 */
export function lastOpenedThreadKey(userId: string): string {
  return `mal_lastThreadId:${userId}`;
}

/** 读上次打开的会话 id；没有、只有空白或 storage 抛异常都返回 null（null = 没有可恢复的会话）。 */
export function readLastOpenedThreadId(
  storage: Pick<Storage, "getItem">,
  userId: string,
): string | null {
  try {
    return storage.getItem(lastOpenedThreadKey(userId))?.trim() || null;
  } catch {
    return null;
  }
}

/** 写入或清除上次打开的会话 id；storage 不可用时静默失败，恢复属尽力而为。 */
export function writeLastOpenedThreadId(
  storage: Pick<Storage, "setItem" | "removeItem">,
  userId: string,
  threadId: string | null,
): void {
  try {
    if (threadId) storage.setItem(lastOpenedThreadKey(userId), threadId);
    else storage.removeItem(lastOpenedThreadKey(userId));
  } catch {
    // storage 不可用；恢复只是尽力而为，这里必须静默。
  }
}

/**
 * 存下来的 id 只能恢复到当前列表真的有的会话（服务端才是事实）：已删、换了用户、超出已加载页的旧 id
 * 一律返回 null，不会打开一个幽灵会话。
 */
export function restorableThreadId(
  storedId: string | null,
  items: readonly { id: string; deletedAt: number }[],
): string | null {
  if (!storedId) return null;
  const match = items.find((item) => item.id === storedId && item.deletedAt === 0);
  return match ? match.id : null;
}

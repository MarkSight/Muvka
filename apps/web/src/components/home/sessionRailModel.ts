/**
 * Creation session rail model (首页会话式生成与项目选择 D-005, T-E06-F05-035).
 *
 * Pure logic only — sorting, search filtering, cursor pagination, the rename
 * flow and drawer mutual exclusion live here so `CreationSessionRail` stays a
 * props-driven component and `CreationHomeShell` stays the single state owner.
 * The rail never fetches and never reads transcripts (D-012).
 */

export interface SessionRailItem {
  id: string;
  title: string;
  scopeKind: "private" | "project";
  projectId: string | null;
  lastSubmittedAt: number;
  deletedAt: number;
  favorite: boolean;
}

export const SESSION_LIST_PAGE_SIZE = 30;

/** D-005: `lastSubmittedAt,id` descending. Does not mutate the input array. */
export function sortSessions<T extends SessionRailItem>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.lastSubmittedAt !== b.lastSubmittedAt) return b.lastSubmittedAt - a.lastSubmittedAt;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return 0;
  });
}

/** Case-insensitive substring match on the display title. */
export function filterSessions<T extends SessionRailItem>(items: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter((item) => item.title.toLowerCase().includes(needle));
}

/**
 * Display pipeline: soft-deleted rows never render (D-015 hides them), the
 * search filter applies on top, and the D-005 order is enforced last so the
 * rail renders identically no matter how the parent merged its pages.
 */
export function visibleSessions<T extends SessionRailItem>(
  items: readonly T[],
  query: string,
): T[] {
  return sortSessions(filterSessions(items, query)).filter((item) => item.deletedAt === 0);
}

/**
 * Concatenates one cursor page into the accumulated list, dropping ids that
 * are already present (in either argument) so a racing/stale page response
 * can never duplicate a row (D-005 pagination + search race).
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

/** Builds the `GET /api/creation/threads` URL; absent cursor/query stay unset. */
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

/** The remaining exclusive drawer panel (the asset library drawer was removed). */
export type DrawerId = "history";

export interface DrawerState {
  historyOpen: boolean;
}

/**
 * D-011 mobile drawer mutual exclusion. Only the history drawer remains after
 * the asset-library panel was removed; the helper keeps its `(state, drawer,
 * open)` shape so a future drawer can be added back without touching callers.
 */
export function resolveExclusiveDrawer(
  current: DrawerState,
  drawer: DrawerId,
  open: boolean,
): DrawerState {
  void drawer;
  if (!open) return { ...current, historyOpen: false };
  return { historyOpen: true };
}

export interface RenameState {
  editingId: string | null;
  draftTitle: string;
}

export const IDLE_RENAME: RenameState = { editingId: null, draftTitle: "" };

export function startRename(state: RenameState, id: string, currentTitle: string): RenameState {
  return { editingId: id, draftTitle: currentTitle };
}

export function setRenameDraft(state: RenameState, draftTitle: string): RenameState {
  return { ...state, draftTitle };
}

export function cancelRename(): RenameState {
  return IDLE_RENAME;
}

/**
 * D-005: once a user title exists it must not be silently overwritten, and a
 * no-op edit must not fire a PATCH — an empty (or whitespace-only) draft and
 * an unchanged draft both commit nothing and reset the flow.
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

/** D-005: project sessions badge the projectId tail (last 4 chars). */
export function projectBadgeTail(projectId: string | null): string | null {
  if (!projectId) return null;
  return projectId.slice(-4);
}

/*
 * 20260912 浏览器实测修复（D-002/D-005 刷新恢复）: last-opened-thread
 * persistence. The server's session list stays the restore truth — only the
 * thread id is persisted and re-opened, never any request content. Storage is
 * injected so the model stays pure and SSR-safe; every access is guarded so a
 * privacy-mode/quota failure degrades to "no restore" instead of crashing.
 */

/** Per-user storage key (repo convention: flat `mal_` prefixed keys). */
export function lastOpenedThreadKey(userId: string): string {
  return `mal_lastThreadId:${userId}`;
}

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

export function writeLastOpenedThreadId(
  storage: Pick<Storage, "setItem" | "removeItem">,
  userId: string,
  threadId: string | null,
): void {
  try {
    if (threadId) storage.setItem(lastOpenedThreadKey(userId), threadId);
    else storage.removeItem(lastOpenedThreadKey(userId));
  } catch {
    // Storage unavailable — restore is best-effort by design.
  }
}

/**
 * A stored id may only re-open a thread the loaded list actually shows
 * (server truth): stale ids — deleted, other user, beyond the loaded pages —
 * resolve to null instead of re-opening a ghost session.
 */
export function restorableThreadId(
  storedId: string | null,
  items: readonly { id: string; deletedAt: number }[],
): string | null {
  if (!storedId) return null;
  const match = items.find((item) => item.id === storedId && item.deletedAt === 0);
  return match ? match.id : null;
}

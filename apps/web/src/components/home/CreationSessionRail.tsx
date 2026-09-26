"use client";

/**
 * 会话左栏的展示层：会话列表，以及新建/搜索/重命名/收藏/两步软删除的交互。
 *
 * owner：左栏 UI 的 owner；排序、搜索过滤、游标分页与重命名状态机都在
 * `sessionRailModel.ts`，数据由 `CreationHomeShell` 取（D-012）。本组件不取数、
 * 不读会话正文。
 * 数据来源：`items` 是父级已应用 `visibleSessions`（排序/过滤/软删除）的展示列表；
 * `loadError` 区分「读取失败」与「成功但为空」——没有数据时给错误 + 重试，有缓存数据时给
 * stale 提示，都不静默吞掉错误；`draftThreadIds` 标出存有未发送草稿的会话。
 * 状态集合：列表 = 正常 / 空 / 读取失败（含缓存）；行内三态 = 常态 / 重命名中 / 待删除确认；
 * 收起（`collapsed`）时退化成字母 chip 列。没有 loading 骨架，加载由父级控制。
 * 响应式档位：只跟随外侧 `AppSidebar` 的收起状态（`useSidebarSlot`），不自行判定断点；
 * 交互元素 `min-h-11`（44px）。
 * 动画：只有 hover/选中态的颜色过渡，没有常驻位移动画。
 *
 * 被 `apps/web/src/components/home/creationHomeProtected.tokens.test.tsx` 按源码文本扫描：
 * 载入失败/过期与删除确认必须用 status 语义 token，且不得出现原色类（amber/red 系列）、
 * 任意 px 字号与旧圆角类。改注释与样式前先看该断言（D-013）。
 */

import { useSidebarSlot } from "@/components/shell/sidebarCollapse";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { Check, Lock, Pencil, Plus, Search, Star, Trash2, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  IDLE_RENAME,
  type RenameState,
  type SessionRailItem,
  cancelRename,
  commitRename,
  projectBadgeTail,
  setRenameDraft,
  startRename,
} from "./sessionRailModel";

/** 左栏 props：列表数据、三个开关状态与各交互回调。 */
export interface CreationSessionRailProps {
  /** 展示用列表：父级已应用 `visibleSessions`（排序/过滤/软删除）。 */
  items: SessionRailItem[];
  query: string;
  onQueryChange: (query: string) => void;
  activeThreadId: string | null;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  newThreadPending: boolean;
  onRenameThread: (threadId: string, title: string) => void;
  onToggleFavorite: (threadId: string, favorite: boolean) => void;
  /** 两步软删除：哪一行显示确认文案由 shell 决定。 */
  pendingDeleteId: string | null;
  onDeleteRequest: (threadId: string) => void;
  onDeleteConfirm: (threadId: string) => void;
  onDeleteCancel: () => void;
  deletePending: boolean;
  hasMore: boolean;
  loadMorePending: boolean;
  onLoadMore: () => void;
  /**
   * D-012：数据容器的查询契约由父级持有。`loadError` 用来区分「读取失败」与
   * 「成功但为空」——没有条目时左栏给错误 + 重试而不是「暂无会话」；有缓存条目时给
   * stale 提示，而不是把错误悄悄藏掉。
   */
  loadError?: boolean;
  onRetryLoad?: () => void;
  /** 为真时由共享 `AppSidebar` 提供这些固定槽位。 */
  hideHeader?: boolean;
  /** 存有未发送草稿（草稿系统）的会话，在列表里标记出来。 */
  draftThreadIds?: ReadonlySet<string>;
}

/**
 * 左栏「新建会话」主按钮；收起时只留图标，但仍带无障碍名与 title。
 */
export function CreationSessionPrimaryAction(props: {
  onNewThread: () => void;
  pending: boolean;
}) {
  const { t } = useI18n();
  const { collapsed } = useSidebarSlot();
  return (
    <button
      type="button"
      className={`rail-primary ${collapsed ? "justify-center px-0" : "justify-start px-3"}`}
      onClick={props.onNewThread}
      disabled={props.pending}
      aria-label={t.creationHomeNewSession}
      title={t.creationHomeNewSession}
    >
      <Plus size={16} aria-hidden="true" />
      <span className="truncate" data-rail-collapsible>
        {t.creationHomeNewSession}
      </span>
    </button>
  );
}

/**
 * 左栏搜索框。收起态显示一个图标按钮，点击后展开侧栏并把焦点交给输入框
 * （`focusOnExpand` 配合 `useSidebarSlot().expand`）。
 */
export function CreationSessionSearch(props: {
  query: string;
  onQueryChange: (query: string) => void;
}) {
  const { t } = useI18n();
  const { collapsed, expand } = useSidebarSlot();
  const [focusOnExpand, setFocusOnExpand] = useState(false);
  if (collapsed) {
    // 收起态：一个图标按钮，展开侧栏并把焦点落到输入框。
    return (
      <button
        type="button"
        className="btn-ghost min-h-11 w-full justify-center px-0"
        aria-label={t.creationHomeRailSearchOpen}
        title={t.creationHomeRailSearchOpen}
        onClick={() => {
          setFocusOnExpand(true);
          expand();
        }}
      >
        <Search size={16} aria-hidden="true" />
      </button>
    );
  }
  return (
    <div className="rail-search">
      <Search size={14} aria-hidden="true" className="shrink-0 text-zinc-500" />
      <input
        type="search"
        className="w-full min-w-0 bg-transparent text-sm text-zinc-200 outline-none placeholder:text-zinc-500"
        value={props.query}
        placeholder={t.creationHomeSearchPlaceholder}
        aria-label={t.creationHomeSearchPlaceholder}
        // biome-ignore lint/a11y/noAutofocus: only after the user pressed the collapsed search icon.
        autoFocus={focusOnExpand}
        onBlur={() => setFocusOnExpand(false)}
        onChange={(event) => props.onQueryChange(event.target.value)}
      />
    </div>
  );
}

/**
 * 渲染会话列表（或收起态的字母 chip 列），并把选择、重命名、收藏、删除等意图原样上报。
 * 重命名草稿是本组件的局部 state，提交/取消由 `sessionRailModel` 的状态机决定。
 */
export function CreationSessionRail(props: CreationSessionRailProps) {
  const { t } = useI18n();
  const [rename, setRename] = useState<RenameState>(IDLE_RENAME);
  const { collapsed, expand } = useSidebarSlot();

  if (collapsed) {
    // 收起态：每个会话都是一个字母 chip，仍保持一次点击可达（title 进入无障碍名）；
    // 编辑类动作只在展开列表里提供。
    return (
      <ul className="flex list-none flex-col items-center gap-1.5 py-1" data-rail-compact="true">
        {props.loadError && (
          <li>
            <button
              type="button"
              className="rail-monogram"
              data-tone="warning"
              aria-label={
                props.items.length > 0 ? t.creationHomeRailStale : t.creationHomeRailUnavailable
              }
              title={
                props.items.length > 0 ? t.creationHomeRailStale : t.creationHomeRailUnavailable
              }
              onClick={() => (props.onRetryLoad ? props.onRetryLoad() : expand())}
            >
              !
            </button>
          </li>
        )}
        {props.items.map((item) => {
          const title = item.title.trim() || t.creationHomeUntitledSession;
          return (
            <li key={item.id}>
              <button
                type="button"
                className="rail-monogram"
                data-favorite={item.favorite ? "true" : undefined}
                data-draft={props.draftThreadIds?.has(item.id) ? "true" : undefined}
                aria-label={title}
                title={title}
                aria-current={props.activeThreadId === item.id ? "true" : undefined}
                onClick={() => props.onSelectThread(item.id)}
              >
                {Array.from(title)[0] ?? "·"}
              </button>
            </li>
          );
        })}
        {props.hasMore && (
          <li>
            <button
              type="button"
              className="rail-monogram"
              data-tone="muted"
              aria-label={t.creationHomeLoadMore}
              title={t.creationHomeLoadMore}
              disabled={props.loadMorePending}
              onClick={props.onLoadMore}
            >
              …
            </button>
          </li>
        )}
      </ul>
    );
  }

  function commitEdit(item: SessionRailItem) {
    const { state, submission } = commitRename(rename, item.title);
    setRename(state);
    if (submission) props.onRenameThread(submission.id, submission.title);
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!props.hideHeader && (
        <div className="flex flex-col gap-2 p-2.5">
          <CreationSessionPrimaryAction
            onNewThread={props.onNewThread}
            pending={props.newThreadPending}
          />
          <CreationSessionSearch query={props.query} onQueryChange={props.onQueryChange} />
        </div>
      )}

      <ul className="flex min-h-0 flex-1 list-none flex-col gap-0.5 overflow-y-auto p-2 pt-0">
        {props.loadError && props.items.length > 0 && (
          <li className="px-2 py-2" data-rail-cached-stale="true">
            <div className="rounded-lg border border-status-warning-border bg-status-warning-soft px-2 py-1.5 text-11 text-status-warning-fg">
              {t.creationHomeRailStale}
            </div>
            {props.onRetryLoad && (
              <button
                type="button"
                className="mt-1 w-full rounded-lg px-2 py-1 text-left text-11 text-status-warning-fg hover:bg-status-warning-soft"
                onClick={props.onRetryLoad}
              >
                {t.retry}
              </button>
            )}
          </li>
        )}
        {props.items.map((item) => {
          const deleting = props.pendingDeleteId === item.id;
          const renaming = rename.editingId === item.id;
          return (
            <li key={item.id} className="creation-session-item">
              {renaming ? (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    commitEdit(item);
                  }}
                >
                  <input
                    className="input min-h-11 min-w-0 flex-1"
                    value={rename.draftTitle}
                    aria-label={t.creationHomeRename}
                    onChange={(event) => setRename(setRenameDraft(rename, event.target.value))}
                  />
                  <RailIconButton
                    label={t.creationHomeRenameSave}
                    onClick={() => commitEdit(item)}
                    disabled={props.deletePending}
                  >
                    <Check size={15} aria-hidden="true" />
                  </RailIconButton>
                  <RailIconButton label={t.cancel} onClick={() => setRename(cancelRename())}>
                    <X size={15} aria-hidden="true" />
                  </RailIconButton>
                </form>
              ) : deleting ? (
                <div className="flex min-h-11 flex-wrap items-center gap-1 rounded-lg border border-status-danger-border bg-status-danger-soft px-2 py-1">
                  <span className="min-w-0 flex-1 text-xs text-status-danger-fg">
                    {t.creationHomeDeleteConfirm}
                  </span>
                  <RailIconButton
                    label={t.creationHomeDelete}
                    danger
                    disabled={props.deletePending}
                    onClick={() => props.onDeleteConfirm(item.id)}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                  </RailIconButton>
                  <RailIconButton label={t.cancel} onClick={props.onDeleteCancel}>
                    <X size={15} aria-hidden="true" />
                  </RailIconButton>
                </div>
              ) : (
                // 一个会话一行（2026-09-24）：标题与范围、草稿标记同行；编辑动作在 hover /
                // 键盘聚焦时出现，不再占第二行。
                <div
                  className="rail-session"
                  data-active={props.activeThreadId === item.id ? "true" : undefined}
                >
                  <button
                    type="button"
                    className="rail-session-select"
                    onClick={() => props.onSelectThread(item.id)}
                    title={item.title}
                    aria-current={props.activeThreadId === item.id ? "true" : undefined}
                  >
                    {/* 自动标题是异步补上的，占位文案覆盖「还没有标题」的那段时间。 */}
                    <span className="rail-session-title">
                      {item.title.trim() || t.creationHomeUntitledSession}
                    </span>
                    <span className="rail-session-marks">
                      {props.draftThreadIds?.has(item.id) && (
                        <span className="rail-draft-badge" data-rail-draft="true">
                          {t.creationDraftBadge}
                        </span>
                      )}
                      <SessionScopeBadge item={item} />
                    </span>
                  </button>
                  <div
                    className="rail-session-actions"
                    data-favorite={item.favorite ? "true" : undefined}
                  >
                    <RailIconButton
                      label={item.favorite ? t.creationHomeUnfavorite : t.creationHomeFavorite}
                      pressed={item.favorite}
                      onClick={() => props.onToggleFavorite(item.id, !item.favorite)}
                    >
                      <Star
                        size={13}
                        aria-hidden="true"
                        className={item.favorite ? "fill-current text-status-warning-fg" : ""}
                      />
                    </RailIconButton>
                    <RailIconButton
                      label={t.creationHomeRename}
                      onClick={() =>
                        setRename((current) =>
                          current.editingId === item.id
                            ? cancelRename()
                            : startRename(current, item.id, item.title),
                        )
                      }
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </RailIconButton>
                    <RailIconButton
                      label={t.creationHomeDelete}
                      danger
                      onClick={() => props.onDeleteRequest(item.id)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </RailIconButton>
                  </div>
                </div>
              )}
            </li>
          );
        })}
        {props.items.length === 0 && props.loadError && (
          <li className="px-2 py-3" data-rail-load-error="true">
            <div className="rounded-lg border border-status-warning-border bg-status-warning-soft px-2 py-2 text-xs text-status-warning-fg">
              {t.creationHomeRailUnavailable}
            </div>
            {props.onRetryLoad && (
              <button
                type="button"
                className="mt-1 w-full rounded-lg border border-line px-2 py-1 text-xs text-fg hover:bg-hover-on-panel"
                onClick={props.onRetryLoad}
              >
                {t.retry}
              </button>
            )}
          </li>
        )}
        {props.items.length === 0 && !props.loadError && (
          <li className="px-2 py-3 text-xs text-zinc-400" data-rail-collapsible>
            {t.creationHomeSessionEmpty}
          </li>
        )}
      </ul>

      {props.hasMore && (
        <div className="p-2 pt-0" data-rail-collapsible>
          <button
            type="button"
            className="btn-ghost min-h-11 w-full justify-center"
            onClick={props.onLoadMore}
            disabled={props.loadMorePending}
          >
            {t.creationHomeLoadMore}
          </button>
        </div>
      )}
    </div>
  );
}

/** D-005：项目会话显示 projectId 尾号，私有会话显示锁图标。 */
function SessionScopeBadge({ item }: { item: SessionRailItem }): ReactNode {
  const { t } = useI18n();
  if (item.scopeKind !== "project") {
    return (
      <span
        className="inline-flex items-center"
        role="img"
        aria-label={t.creationHomePrivateBadge}
        title={t.creationHomePrivateBadge}
      >
        <Lock size={11} aria-hidden="true" />
      </span>
    );
  }
  const tail = projectBadgeTail(item.projectId) ?? "";
  const label = interpolateMessage(t.creationHomeProjectBadge, { id: tail });
  return (
    <span
      className="inline-flex items-center rounded-full bg-zinc-800 px-1.5 py-px text-zinc-400"
      role="img"
      aria-label={label}
      title={label}
    >
      #{tail}
    </span>
  );
}

/**
 * 行内图标按钮：统一 44px 触控目标，`aria-label`/`title` 用同一个文案；
 * `danger` 只改配色语义，`pressed` 用于收藏这类开关。
 */
function RailIconButton({
  label,
  onClick,
  children,
  pressed,
  danger,
  disabled,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  pressed?: boolean;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="rail-icon"
      data-danger={danger ? "true" : undefined}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
    >
      {children}
    </button>
  );
}

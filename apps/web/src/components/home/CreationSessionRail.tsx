"use client";

/**
 * Creation session rail (首页会话式生成与项目选择 D-005/D-012, T-E06-F05-035).
 *
 * Purely props-driven: the parent (CreationHomeShell) owns fetching, sorting,
 * filtering and mutations. This component renders the list plus the
 * new/search/rename/favorite/soft-delete affordances and reports every intent
 * back through callbacks. It never fetches and never reads transcripts.
 *
 * D-010: every interactive element is a real `<button>`/`<input>` with a
 * 44px touch target (min-h-11), visible focus, i18n labels and aria state.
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

export interface CreationSessionRailProps {
  /** Display-ready list: parent applies visibleSessions (sort/filter/soft-delete). */
  items: SessionRailItem[];
  query: string;
  onQueryChange: (query: string) => void;
  activeThreadId: string | null;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  newThreadPending: boolean;
  onRenameThread: (threadId: string, title: string) => void;
  onToggleFavorite: (threadId: string, favorite: boolean) => void;
  /** Two-step soft delete: the shell owns which row shows the confirm copy. */
  pendingDeleteId: string | null;
  onDeleteRequest: (threadId: string) => void;
  onDeleteConfirm: (threadId: string) => void;
  onDeleteCancel: () => void;
  deletePending: boolean;
  hasMore: boolean;
  loadMorePending: boolean;
  onLoadMore: () => void;
  /**
   * D-012: the parent data container owns the query contract. `loadError`
   * distinguishes a FAILED read from a successful empty list — with no items
   * the rail shows an error + retry instead of "no sessions"; with cached
   * items it shows a stale-cache notice instead of silently hiding the error.
   */
  loadError?: boolean;
  onRetryLoad?: () => void;
  /** Shared AppSidebar supplies these fixed slots when true. */
  hideHeader?: boolean;
  /** Sessions holding an unsent draft (草稿系统) — marked in the list. */
  draftThreadIds?: ReadonlySet<string>;
}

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

export function CreationSessionSearch(props: {
  query: string;
  onQueryChange: (query: string) => void;
}) {
  const { t } = useI18n();
  const { collapsed, expand } = useSidebarSlot();
  const [focusOnExpand, setFocusOnExpand] = useState(false);
  if (collapsed) {
    // Compact form: an icon that opens the full sidebar with the field focused.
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

export function CreationSessionRail(props: CreationSessionRailProps) {
  const { t } = useI18n();
  const [rename, setRename] = useState<RenameState>(IDLE_RENAME);
  const { collapsed, expand } = useSidebarSlot();

  if (collapsed) {
    // Icon column: every session stays one click away as a monogram chip
    // (title in the accessible name/tooltip); edit actions live in the full list.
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
                // One row per session (2026-09-24): title with its scope and draft
                // markers inline; the edit actions reveal on hover / keyboard
                // focus instead of taking a second line.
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
                    {/* Auto-titling fills the title asynchronously; the placeholder covers the untitled window. */}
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

/** D-005: project sessions badge the projectId tail; private sessions get a lock. */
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

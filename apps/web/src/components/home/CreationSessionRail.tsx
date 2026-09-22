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
}

export function CreationSessionPrimaryAction(props: {
  onNewThread: () => void;
  pending: boolean;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="btn-ghost min-h-11 w-full justify-start gap-2 px-3"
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
  return (
    <div
      className="flex min-h-11 items-center gap-1.5 rounded-md border border-edge bg-surface px-2.5 focus-within:border-accent"
      data-rail-collapsible
    >
      <Search size={14} aria-hidden="true" className="shrink-0 text-zinc-500" />
      <input
        type="search"
        className="w-full min-w-0 bg-transparent text-sm text-zinc-200 outline-none placeholder:text-zinc-500"
        value={props.query}
        placeholder={t.creationHomeSearchPlaceholder}
        aria-label={t.creationHomeSearchPlaceholder}
        onChange={(event) => props.onQueryChange(event.target.value)}
      />
    </div>
  );
}

export function CreationSessionRail(props: CreationSessionRailProps) {
  const { t } = useI18n();
  const [rename, setRename] = useState<RenameState>(IDLE_RENAME);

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
            <div className="rounded-md border border-amber-900/50 bg-amber-950/20 px-2 py-1.5 text-[11px] text-amber-300">
              {t.creationHomeRailStale}
            </div>
            {props.onRetryLoad && (
              <button
                type="button"
                className="mt-1 w-full rounded-md px-2 py-1 text-left text-[11px] text-amber-300 hover:bg-amber-950/30"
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
                <div className="flex min-h-11 flex-wrap items-center gap-1 rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1">
                  <span className="min-w-0 flex-1 text-xs text-red-100">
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
                <>
                  <button
                    type="button"
                    className="block w-full min-h-11 rounded-md px-2.5 py-2 text-left hover:bg-zinc-800/60"
                    onClick={() => props.onSelectThread(item.id)}
                    title={item.title}
                    aria-current={props.activeThreadId === item.id ? "true" : undefined}
                  >
                    {/* Auto-titling fills the title asynchronously; the placeholder covers the untitled window. */}
                    <span className="block truncate text-sm text-zinc-200">
                      {item.title.trim() || t.creationHomeUntitledSession}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                      <SessionScopeBadge item={item} />
                    </span>
                  </button>
                  <div className="flex items-center gap-0.5 pb-1 pl-1">
                    <RailIconButton
                      label={item.favorite ? t.creationHomeUnfavorite : t.creationHomeFavorite}
                      pressed={item.favorite}
                      onClick={() => props.onToggleFavorite(item.id, !item.favorite)}
                    >
                      <Star
                        size={14}
                        aria-hidden="true"
                        className={item.favorite ? "fill-current text-amber-400" : ""}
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
                      <Pencil size={14} aria-hidden="true" />
                    </RailIconButton>
                    <RailIconButton
                      label={t.creationHomeDelete}
                      danger
                      onClick={() => props.onDeleteRequest(item.id)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </RailIconButton>
                  </div>
                </>
              )}
            </li>
          );
        })}
        {props.items.length === 0 && props.loadError && (
          <li className="px-2 py-3" data-rail-load-error="true">
            <div className="rounded-md border border-amber-900/50 bg-amber-950/20 px-2 py-2 text-xs text-amber-300">
              {t.creationHomeRailUnavailable}
            </div>
            {props.onRetryLoad && (
              <button
                type="button"
                className="mt-1 w-full rounded-md border border-edge px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-900"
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
      className={`btn-icon ${danger ? "hover:text-red-300" : ""} disabled:opacity-50`}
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

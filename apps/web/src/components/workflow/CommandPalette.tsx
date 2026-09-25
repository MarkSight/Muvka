"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import type { WorkflowSearchItem, WorkflowSearchResult } from "@markartland/shared";
import { ArrowDown, ArrowUp, Command, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";

export const MIN_QUERY_LENGTH = 2;
export const SEARCH_DEBOUNCE_MS = 250;

export interface CommandPaletteRecentItem {
  id: string;
  title: string;
  subtitle?: string;
  route: string;
}

export function CommandPalette({
  projectId,
  open,
  onOpenChange,
  recentItems = [],
  onNavigate,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  recentItems?: CommandPaletteRecentItem[];
  onNavigate?: (item: WorkflowSearchItem | CommandPaletteRecentItem) => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const text = (key: string, fallback: string) => (t as Record<string, string>)[key] ?? fallback;
  const [query, setQuery] = useState("");
  const [response, setResponse] = useState<{
    projectId: string;
    query: string;
    groups: WorkflowSearchResult[];
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const groups =
    response?.projectId === projectId && response.query === query.trim() ? response.groups : [];
  const items = useMemo(() => groups.flatMap((group) => group.items), [groups]);

  const defaultShortcuts: CommandPaletteRecentItem[] = useMemo(
    () => [
      { id: "shortcut-novel", title: t.novel, subtitle: "/novel", route: "/p/:projectId/novel" },
      {
        id: "shortcut-script",
        title: t.script,
        subtitle: "/script",
        route: "/p/:projectId/script",
      },
      {
        id: "shortcut-production",
        title: t.production,
        subtitle: "/production",
        route: "/p/:projectId/production",
      },
      {
        id: "shortcut-canvas",
        title: t.canvas,
        subtitle: "/canvas",
        route: "/p/:projectId/canvas",
      },
      {
        id: "shortcut-assets",
        title: t.assets,
        subtitle: "/assets",
        route: "/p/:projectId/assets",
      },
      { id: "shortcut-tasks", title: t.tasks, subtitle: "/tasks", route: "/p/:projectId/tasks" },
    ],
    [t],
  );

  const displayItems =
    query.trim().length < MIN_QUERY_LENGTH
      ? recentItems.length > 0
        ? recentItems
        : defaultShortcuts
      : items;

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setResponse(null);
    setFailed(false);
    setSelectedIndex(0);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const normalized = query.trim();
    if (normalized.length < MIN_QUERY_LENGTH) {
      setResponse(null);
      setFailed(false);
      setSelectedIndex(0);
      return;
    }
    let cancelled = false;
    setFailed(false);
    setSelectedIndex(0);
    const timer = window.setTimeout(() => {
      void api<WorkflowSearchResult[]>(
        `/api/projects/${encodeURIComponent(projectId)}/workflow/search?q=${encodeURIComponent(normalized)}`,
      )
        .then((next) => {
          if (cancelled) return;
          setResponse({ projectId, query: normalized, groups: next });
          setFailed(false);
          setSelectedIndex(0);
        })
        .catch(() => {
          if (cancelled) return;
          setFailed(true);
          setResponse(null);
          setSelectedIndex(0);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, projectId, query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onOpenChange(false);
        return;
      }
      if (!displayItems.length) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((index) => (index + 1) % displayItems.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((index) => (index - 1 + displayItems.length) % displayItems.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        const item = displayItems[selectedIndex];
        if (item) navigate(item);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, displayItems, selectedIndex, onOpenChange]);

  function navigate(item: WorkflowSearchItem | CommandPaletteRecentItem) {
    onNavigate?.(item);
    router.push(item.route.replace("/p/:projectId/", `/p/${encodeURIComponent(projectId)}/`));
    onOpenChange(false);
  }

  if (!open) return null;

  let flatIndex = 0;
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-[var(--mal-overlay-modal)] p-6 pt-[12vh]"
      role="presentation"
    >
      <button
        type="button"
        className="absolute inset-0 h-full w-full cursor-default"
        aria-label={t.cancel}
        onClick={() => onOpenChange(false)}
      />
      <dialog
        open
        className="panel relative z-10 w-full max-w-2xl overflow-hidden border border-line shadow-modal"
        aria-label={text("workflowCommandOpen", "Command palette")}
      >
        <div className="flex items-center gap-3 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 text-fg-subtle" aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={text("workflowSearchPlaceholder", "Search this project")}
            className="min-w-0 flex-1 bg-transparent text-sm text-fg-heading outline-none placeholder:text-fg-placeholder"
            aria-label={text("workflowSearchPlaceholder", "Search this project")}
          />
          <kbd className="hidden items-center gap-1 rounded-keycap border border-line px-1.5 py-0.5 text-10 text-fg-subtle sm:flex">
            <Command className="h-3 w-3" aria-hidden="true" />K
          </kbd>
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-2">
          {failed ? (
            <p className="px-3 py-8 text-center text-sm text-status-warning-fg">
              {text("workflowGuideCommandPaletteUnavailable", "Search is temporarily unavailable.")}
            </p>
          ) : query.trim().length < MIN_QUERY_LENGTH ? (
            <>
              <p className="px-3 pb-2 pt-1 text-11 font-medium uppercase tracking-wider text-fg-subtle">
                {recentItems.length
                  ? text("workflowGuideCommandPaletteRecent", "Recent")
                  : text("workflowGuideCommandPaletteQuickNav", "Quick Navigation")}
              </p>
              {displayItems.length ? (
                displayItems.map((item, index) => (
                  <SearchResultButton
                    key={item.id}
                    item={item}
                    selected={index === selectedIndex}
                    onClick={() => navigate(item)}
                    onMouseEnter={() => setSelectedIndex(index)}
                  />
                ))
              ) : (
                <p className="px-3 py-8 text-center text-sm text-fg-subtle">
                  {text(
                    "workflowGuideCommandPaletteNoQuery",
                    "Start typing to search this project.",
                  )}
                </p>
              )}
            </>
          ) : !items.length ? (
            <p className="px-3 py-8 text-center text-sm text-fg-subtle">
              {text("workflowGuideCommandPaletteEmpty", "No results. Try another search term.")}
            </p>
          ) : (
            groups.map((group) => (
              <section key={group.kind} className="mb-2 last:mb-0">
                <h2 className="px-3 pb-1 pt-2 text-11 font-medium uppercase tracking-wider text-fg-subtle">
                  {text(groupLabelKey(group.kind), group.kind)}
                  {group.truncated ? " · …" : ""}
                </h2>
                {group.items.map((item) => {
                  const index = flatIndex++;
                  return (
                    <SearchResultButton
                      key={item.id}
                      item={item}
                      selected={index === selectedIndex}
                      onClick={() => navigate(item)}
                      onMouseEnter={() => setSelectedIndex(index)}
                    />
                  );
                })}
              </section>
            ))
          )}
        </div>
        <div className="flex items-center gap-3 border-t border-line px-4 py-2 text-10 text-fg-subtle">
          <span className="inline-flex items-center gap-1">
            <ArrowUp className="h-3 w-3" />
            <ArrowDown className="h-3 w-3" /> {t.confirmAction}
          </span>
          <span>Enter</span>
          <span>Esc</span>
        </div>
      </dialog>
    </div>
  );
}

function groupLabelKey(kind: WorkflowSearchResult["kind"]): string {
  const keys: Record<WorkflowSearchResult["kind"], string> = {
    chapter: "workflowGuideSearchGroupChapters",
    script_episode: "workflowGuideSearchGroupEpisodes",
    storyboard: "workflowGuideSearchGroupStoryboards",
    video_track: "workflowGuideSearchGroupTracks",
    asset: "workflowGuideSearchGroupAssets",
    task: "workflowGuideSearchGroupTasks",
  };
  return keys[kind];
}

function SearchResultButton({
  item,
  selected,
  onClick,
  onMouseEnter,
}: {
  item: WorkflowSearchItem | CommandPaletteRecentItem;
  selected: boolean;
  onClick: () => void;
  onMouseEnter: () => void;
}) {
  return (
    <button
      type="button"
      className={`flex w-full items-start gap-3 rounded-lg px-3 py-2 text-left ${selected ? "bg-hover-on-panel" : "hover:bg-hover"}`}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
    >
      <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
      <span className="min-w-0">
        <span className="block truncate text-sm text-fg-heading">{item.title}</span>
        {item.subtitle ? (
          <span className="block truncate text-xs text-fg-subtle">{item.subtitle}</span>
        ) : null}
      </span>
    </button>
  );
}

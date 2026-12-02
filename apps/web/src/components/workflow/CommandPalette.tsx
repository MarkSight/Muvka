"use client";

/**
 * 命令面板：项目内搜索加阶段快捷入口，打开后用键盘选目标。
 *
 * 数据通道：调用方给的 `open`/`projectId` → 本组件 → `api` →
 * `GET /api/projects/[projectId]/workflow/search`（服务端 `lib/server/workflowGuide.ts`）→ 按 `kind` 分组渲染。
 * 边界：检索、排序与每组条数上限都在服务端，本组件不过滤也不缓存结果；失败时只显示一句不可用。
 * `recentItems` 由调用方提供，缺省时用内置的 6 个阶段入口。
 * 不变量：
 *   1. 搜索结果连同发起时的 `projectId` 和查询串一起存，只有两者都与当前状态一致才渲染——
 *      防抖等待期间切换项目或继续输入时，旧响应不得落到新列表上；
 *   2. 查询串 trim 后短于 `MIN_QUERY_LENGTH` 不发请求，并清掉上一条结果。
 * 时序：输入停顿 `SEARCH_DEBOUNCE_MS` 才发请求；响应回来时若已被取消就丢弃，不写状态。
 * 响应式：⌘K 键帽只在 `sm`（≥640px）以上显示，触屏没有物理键盘。
 * 被 `apps/web/src/components/workflow/CommandPalette.test.tsx` 按源码文本扫描：必须保留
 * `MIN_QUERY_LENGTH`、`SEARCH_DEBOUNCE_MS`、`workflow/search`、`window.setTimeout` 以及
 * `event.key` 的 Escape、ArrowDown、ArrowUp 分支的调用形态。
 */
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import type { WorkflowSearchItem, WorkflowSearchResult } from "@muvka/shared";
import { ArrowDown, ArrowUp, Command, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";

/** 触发搜索的最短查询串长度（trim 后计，单位：字符）；更短只当作用户还没开始搜。 */
export const MIN_QUERY_LENGTH = 2;
/** 输入停顿时长，单位 ms；到点才发搜索请求，避免每个按键打一次服务端。 */
export const SEARCH_DEBOUNCE_MS = 250;

/** 未输入查询时展示的一条目标；调用方可用它放「最近访问」，缺省用内置阶段入口。 */
export interface CommandPaletteRecentItem {
  id: string;
  title: string;
  /** 次要说明，通常是路由路径；缺省时列表里只显示标题。 */
  subtitle?: string;
  /** 阶段路由模板，形如 `/p/:projectId/novel`；跳转前才替换成真实项目 ID。 */
  route: string;
}

/** 缺省值用模块常量：默认参数每次渲染都新建数组，会让下面依赖它们的 memo 与键盘监听反复重建。 */
const NO_RECENT_ITEMS: CommandPaletteRecentItem[] = [];
const NO_COMMANDS: CommandPaletteCommand[] = [];

/** 面板里的一条命令：选中后执行 `run` 而不是跳转（如打开项目级对话框）。 */
export interface CommandPaletteCommand {
  id: string;
  title: string;
  subtitle?: string;
  run: () => void;
}

/**
 * 命令面板主体：开关由 `open` 控制，打开时清空查询、重置选中项并把焦点交给输入框。
 *
 * 打开/关闭的快捷键（⌘/Ctrl+K）由父级布局注册，本组件不监听。`onNavigate` 在 `router.push` 之前调用，
 * 供调用方记录「最近访问」；不传就只跳转。
 */
export function CommandPalette({
  projectId,
  open,
  onOpenChange,
  recentItems = NO_RECENT_ITEMS,
  onNavigate,
  commands = NO_COMMANDS,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  recentItems?: CommandPaletteRecentItem[];
  onNavigate?: (item: WorkflowSearchItem | CommandPaletteRecentItem) => void;
  /** 命令：无查询时排在快捷入口之前；有查询时按标题包含匹配，排在搜索结果之前。 */
  commands?: CommandPaletteCommand[];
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

  // 命令行：无查询时全部列出；有查询时按标题包含匹配（不区分大小写）。
  const normalizedQuery = query.trim().toLowerCase();
  const visibleCommands = useMemo(
    () =>
      normalizedQuery.length < MIN_QUERY_LENGTH
        ? commands
        : commands.filter((command) => command.title.toLowerCase().includes(normalizedQuery)),
    [commands, normalizedQuery],
  );
  // 三种列表来源，按优先级取一个：有查询串看搜索结果，否则优先调用方给的最近目标，最后才是内置快捷入口；
  // 命令永远排在最前。
  const displayItems = useMemo<
    Array<WorkflowSearchItem | CommandPaletteRecentItem | CommandPaletteCommand>
  >(
    () => [
      ...visibleCommands,
      ...(normalizedQuery.length < MIN_QUERY_LENGTH
        ? recentItems.length > 0
          ? recentItems
          : defaultShortcuts
        : items),
    ],
    [visibleCommands, normalizedQuery, recentItems, defaultShortcuts, items],
  );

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
      // 输入法组合期间（部分浏览器只报 keyCode 229）不处理快捷键，否则选词的回车会被当成「确认选中」。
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

  /** 选中项落在当前项目里；模板里的项目 ID 只出现在 `/p/:projectId/` 前缀，替换时编码一次。 */
  function navigate(item: WorkflowSearchItem | CommandPaletteRecentItem | CommandPaletteCommand) {
    if ("run" in item) {
      onOpenChange(false);
      item.run();
      return;
    }
    onNavigate?.(item);
    router.push(item.route.replace("/p/:projectId/", `/p/${encodeURIComponent(projectId)}/`));
    onOpenChange(false);
  }

  if (!open) return null;

  // 跨分组连续计数：上下键在 group 之间也能接着走，鼠标悬停用同一个序号改高亮。
  let flatIndex = visibleCommands.length;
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
        className="project-command-palette panel relative z-10 w-full max-w-2xl overflow-hidden border border-line shadow-modal"
        aria-label={text("workflowCommandOpen", "Command palette")}
      >
        <div className="flex items-center gap-3 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 text-fg-subtle" aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={text("workflowSearchPlaceholder", "Search this project")}
            className="min-w-0 flex-1 bg-transparent text-14 text-fg-heading outline-none placeholder:text-fg-placeholder"
            aria-label={text("workflowSearchPlaceholder", "Search this project")}
          />
          <kbd className="hidden items-center gap-1 rounded-keycap border border-line px-1.5 py-0.5 text-10 text-fg-subtle sm:flex">
            <Command className="h-3 w-3" aria-hidden="true" />K
          </kbd>
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-2">
          {failed ? (
            <p className="px-3 py-8 text-center text-13 text-status-warning-fg">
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
                <p className="px-3 py-8 text-center text-13 text-fg-subtle">
                  {text(
                    "workflowGuideCommandPaletteNoQuery",
                    "Start typing to search this project.",
                  )}
                </p>
              )}
            </>
          ) : !items.length && !visibleCommands.length ? (
            <p className="px-3 py-8 text-center text-13 text-fg-subtle">
              {text("workflowGuideCommandPaletteEmpty", "No results. Try another search term.")}
            </p>
          ) : (
            <>
              {visibleCommands.map((command, index) => (
                <SearchResultButton
                  key={command.id}
                  item={command}
                  selected={index === selectedIndex}
                  onClick={() => navigate(command)}
                  onMouseEnter={() => setSelectedIndex(index)}
                />
              ))}
              {groups.map((group) => (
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
              ))}
            </>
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

/** 分组标题的 i18n key；字典缺这个 key 时调用方回退显示 `kind` 原文。 */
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

/**
 * 一条结果行：最近目标与搜索结果共用同一套渲染。
 *
 * `selected` 由父级的键盘序号决定，鼠标悬停时通过 `onMouseEnter` 把序号挪过来，
 * 鼠标和键盘共用同一处高亮，不会出现两个高亮。
 */
function SearchResultButton({
  item,
  selected,
  onClick,
  onMouseEnter,
}: {
  item: WorkflowSearchItem | CommandPaletteRecentItem | CommandPaletteCommand;
  selected: boolean;
  onClick: () => void;
  onMouseEnter: () => void;
}) {
  return (
    <button
      type="button"
      data-highlighted={selected}
      className={`flex w-full items-start gap-3 rounded-lg px-3 py-2 text-left ${selected ? "bg-hover-on-panel" : "hover:bg-hover"}`}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
    >
      <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
      <span className="min-w-0">
        <span className="block truncate text-13 text-fg-heading">{item.title}</span>
        {item.subtitle ? (
          <span className="block truncate text-12 text-fg-subtle">{item.subtitle}</span>
        ) : null}
      </span>
    </button>
  );
}

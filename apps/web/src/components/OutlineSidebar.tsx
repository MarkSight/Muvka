"use client";

/**
 * 小说页的章节目录侧栏：列出章节、标记当前章节，并在传入 `onReorder` 时提供排序入口。
 *
 * UI owner：目录的展示与收集新顺序；重排的落库归小说页（本组件只回传完整 id 顺序，不写接口）。
 * 数据通道：`chapters` 由小说页的章节查询映射而来，本组件不发请求、不缓存。
 * 边界：不给 `onReorder` 时是只读目录——不做拖拽、不渲染上下移按钮（`draggable` 与 `onDragOver` 都以此为准）。
 * 响应式：单列列表，宽度由调用方的栅格决定，无断点分支；无动画。
 */
import { useI18n } from "@/lib/i18n/provider";
import React from "react";

/** 目录项。`index` 是章节在小说里的顺序号，仅用于展示与外部对应，本组件排序时不读它。 */
export interface OutlineChapter {
  id: string;
  title: string;
  index: number;
}

/**
 * 渲染章节目录。
 *
 * 排序结果以完整 id 列表回传，调用方负责提交（接口要求提交全部章节 id，数量不符会 400）。
 * 失败时由调用方提示，本组件不做本地乐观重排，避免界面顺序与库里的 `index` 不一致。
 */
export function OutlineSidebar({
  chapters,
  activeChapterId,
  onSelect,
  onReorder,
}: {
  chapters: OutlineChapter[];
  activeChapterId?: string;
  onSelect?: (chapterId: string) => void;
  onReorder?: (orderedChapterIds: string[]) => void;
}) {
  const { t } = useI18n();
  const [dragIndex, setDragIndex] = React.useState<number | null>(null);
  /** 把 `from` 位置的章节移到 `to`；越界、原地不动或没有 `onReorder` 时直接返回。 */
  function move(from: number, to: number) {
    if (!onReorder || to < 0 || to >= chapters.length || from === to) return;
    const ids = chapters.map((chapter) => chapter.id);
    const [id] = ids.splice(from, 1);
    if (!id) return;
    ids.splice(to, 0, id);
    onReorder(ids);
  }

  return (
    <aside className="space-y-2" aria-label={t.chapterOutline}>
      <h2 className="text-12 font-medium uppercase tracking-wide text-fg-subtle">
        {t.chapterOutline}
      </h2>
      <ol className="space-y-1">
        {chapters.map((chapter, index) => (
          <li
            key={chapter.id}
            draggable={Boolean(onReorder)}
            onDragStart={() => setDragIndex(index)}
            onDragOver={(event) => {
              // 只读目录不拦截默认行为，让浏览器按「不可放置」处理，drop 因此不会触发。
              if (onReorder) event.preventDefault();
            }}
            onDrop={(event) => {
              event.preventDefault();
              if (dragIndex !== null) move(dragIndex, index);
              setDragIndex(null);
            }}
            onDragEnd={() => setDragIndex(null)}
          >
            <div className="flex items-center gap-1">
              <button
                type="button"
                className={`min-w-0 flex-1 truncate rounded-full px-2 py-1 text-left text-14 ${
                  chapter.id === activeChapterId ? "bg-accent/15 text-accent" : "text-fg-muted"
                }`}
                aria-current={chapter.id === activeChapterId ? "page" : undefined}
                title={chapter.title}
                onClick={() => onSelect?.(chapter.id)}
              >
                {chapter.title}
              </button>
              {onReorder && (
                <span className="flex shrink-0 gap-0.5">
                  <button
                    type="button"
                    className="btn-ghost px-1"
                    aria-label={t.moveChapterUp}
                    onClick={() => move(index, index - 1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn-ghost px-1"
                    aria-label={t.moveChapterDown}
                    onClick={() => move(index, index + 1)}
                  >
                    ↓
                  </button>
                </span>
              )}
            </div>
          </li>
        ))}
      </ol>
    </aside>
  );
}

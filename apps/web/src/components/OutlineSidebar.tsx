"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

export interface OutlineChapter {
  id: string;
  title: string;
  index: number;
}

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
      <h2 className="text-xs font-medium uppercase tracking-wide text-zinc-500">
        {t.chapterOutline}
      </h2>
      <ol className="space-y-1">
        {chapters.map((chapter, index) => (
          <li
            key={chapter.id}
            draggable={Boolean(onReorder)}
            onDragStart={() => setDragIndex(index)}
            onDragOver={(event) => {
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
                className={`min-w-0 flex-1 truncate rounded-full px-2 py-1 text-left text-sm ${
                  chapter.id === activeChapterId ? "bg-accent/15 text-accent" : "text-zinc-300"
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

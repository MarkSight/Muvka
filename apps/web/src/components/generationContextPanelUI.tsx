"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import { PinnedContextCards } from "./PinnedContextCards";
import type { GenerationContextView } from "./generationContextPanel";

export function GenerationContextPanel({
  view,
  visible = true,
  onVisibleChange,
}: {
  view: GenerationContextView;
  visible?: boolean;
  onVisibleChange?: (visible: boolean) => void;
}) {
  const { t } = useI18n();
  const [included, setIncluded] = React.useState({ mem: true, pinned: true, boundary: true });
  const toggle = (key: keyof typeof included) =>
    setIncluded((current) => ({ ...current, [key]: !current[key] }));
  if (!visible) {
    return (
      <button type="button" className="btn-ghost text-xs" onClick={() => onVisibleChange?.(true)}>
        {t.contextVisible}
      </button>
    );
  }
  const memLabel =
    view.mem.status === "unavailable"
      ? t.contextUnavailable
      : view.mem.status === "empty"
        ? t.contextEmpty
        : t.contextVisible;
  const memItems = view.mem.status === "ok" ? view.mem.items : [];
  const toggleButton = (key: keyof typeof included) => (
    <button
      type="button"
      className="btn-ghost px-1 text-10"
      onClick={() => toggle(key)}
      aria-pressed={included[key]}
    >
      {included[key] ? t.contextVisible : t.contextHidden}
    </button>
  );
  return (
    <section
      className="space-y-3 rounded-xl border border-line bg-panel p-3"
      aria-label={t.pinnedContext}
    >
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium">{t.pinnedContext}</h2>
        {onVisibleChange && (
          <button
            type="button"
            className="btn-ghost px-1 text-xs"
            onClick={() => onVisibleChange(false)}
          >
            {t.contextHidden}
          </button>
        )}
      </div>
      <div className="rounded-lg border border-line p-2">
        <div className="flex items-center justify-between text-xs text-zinc-500">
          <span>{memLabel}</span>
          {toggleButton("mem")}
        </div>
        {memItems.length > 0 && (
          <ul className={`mt-1 space-y-1 text-xs ${included.mem ? "" : "opacity-50"}`}>
            {memItems.map((item) => (
              <li key={JSON.stringify(item)} className="whitespace-pre-wrap text-zinc-300">
                {typeof item === "string" ? item : JSON.stringify(item)}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="rounded-lg border border-line p-2">
        <div className="flex items-center justify-between">
          <span className="text-xs text-zinc-500">{t.pinnedContext}</span>
          {toggleButton("pinned")}
        </div>
        <div className={included.pinned ? "" : "opacity-50"}>
          <PinnedContextCards
            cards={view.pinnedCards.status === "ok" ? view.pinnedCards.items : []}
          />
        </div>
      </div>
      <div className="flex items-center justify-between text-xs text-zinc-500">
        <span>
          {view.defaultBoundary.includesChapterSummary ? t.chapterOutline : t.rewriteScopeParagraph}
        </span>
        {toggleButton("boundary")}
      </div>
    </section>
  );
}

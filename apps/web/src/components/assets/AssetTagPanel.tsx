"use client";

import { useI18n } from "@/lib/i18n/provider";
import { Plus, X } from "lucide-react";
import React, { useState } from "react";

/**
 * Shared tag panel for assets & derived assets (D-017/D-018).
 * One component backs both editing an asset's tags and filtering the grid:
 * - `edit`: removable chips of the asset's current tags + an add-input.
 * - `filter`: toggle chips over every available tag; selected ones narrow the
 *   grid (intersection) together with typeFilter/keyword in the caller.
 * Tag filtering logic itself lives in the caller; this component only renders
 * and reports toggle/add/remove.
 */
export function AssetTagPanel({
  mode,
  tags,
  selected,
  onToggle,
  onAdd,
  onRemove,
  onClear,
}: {
  mode: "edit" | "filter";
  /** Chips to render: edit = asset's tags; filter = every available tag. */
  tags: string[];
  /** Filter mode: the selected filter tags (intersection). Edit mode: pass [].
   * When omitted, no chip is highlighted. */
  selected?: Iterable<string>;
  /** Filter mode only: toggling a chip narrows the grid. Edit-mode chips are
   * plain labels (remove via the X) — a toggle handler there would render a
   * button that does nothing. */
  onToggle?: (tag: string) => void;
  onAdd?: (tag: string) => void;
  onRemove?: (tag: string) => void;
  onClear?: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const selectedSet = new Set(selected ?? []);

  function submitDraft() {
    const tag = draft.trim();
    if (!tag) return;
    onAdd?.(tag);
    setDraft("");
  }

  if (mode === "edit" && tags.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
        <span className="shrink-0 whitespace-nowrap">{t.noTags}</span>
        <input
          className="input h-6 w-20 min-w-0 px-1.5 py-0.5 text-xs transition-all focus:w-28"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              submitDraft();
            }
          }}
          placeholder={t.addTag}
          aria-label={t.addTag}
        />
        <button
          type="button"
          className="btn-ghost h-6 shrink-0 px-1.5 text-xs"
          disabled={!draft.trim()}
          onClick={submitDraft}
        >
          <Plus size={12} />
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {tags.map((tag) => {
        const active = selectedSet.has(tag);
        return (
          <span
            key={tag}
            className={`inline-flex max-w-[12rem] items-center gap-1 truncate rounded-full border px-2 py-0.5 text-xs ${
              active ? "border-accent bg-accent/15 text-accent" : "border-edge text-zinc-300"
            }`}
          >
            {mode === "filter" ? (
              <button type="button" onClick={() => onToggle?.(tag)} aria-pressed={active}>
                {tag}
              </button>
            ) : (
              <span>{tag}</span>
            )}
            {mode === "edit" && onRemove && (
              <button
                type="button"
                className="text-zinc-400 hover:text-white"
                onClick={() => onRemove(tag)}
                aria-label={`${t.delete} ${tag}`}
              >
                <X size={10} />
              </button>
            )}
          </span>
        );
      })}
      {mode === "edit" && onAdd && (
        <>
          <input
            className="input h-6 w-20 min-w-0 px-1.5 py-0.5 text-xs transition-all focus:w-28"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "Enter") {
                event.preventDefault();
                submitDraft();
              }
            }}
            placeholder={t.addTag}
            aria-label={t.addTag}
          />
          <button
            type="button"
            className="btn-ghost h-6 shrink-0 px-1.5 text-xs"
            disabled={!draft.trim()}
            onClick={submitDraft}
          >
            <Plus size={12} />
          </button>
        </>
      )}
      {mode === "filter" && onClear && selectedSet.size > 0 && (
        <button type="button" className="btn-ghost h-6 px-2 text-xs" onClick={onClear}>
          {t.clearFilter}
        </button>
      )}
    </div>
  );
}

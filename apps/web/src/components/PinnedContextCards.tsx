"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import { useState } from "react";
import type { PinnedCard } from "./generationContextPanel";

export function PinnedContextCards({
  cards,
  onRemove,
  onSearchAndPin,
}: {
  cards: PinnedCard[];
  onRemove?: (id: string) => void;
  onSearchAndPin?: (query: string) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const pin = () => {
    const value = query.trim();
    if (!value || !onSearchAndPin) return;
    onSearchAndPin(value);
    setQuery("");
  };
  return (
    <section className="space-y-1" aria-label={t.pinnedContext}>
      <h3 className="text-xs font-medium text-zinc-400">{t.pinnedContext}</h3>
      {onSearchAndPin && (
        <div className="flex gap-1">
          <input
            className="input min-w-0 flex-1 px-2 py-1 text-xs"
            value={query}
            placeholder={t.pinSearchPlaceholder}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                pin();
              }
            }}
          />
          <button
            type="button"
            className="btn-ghost px-2 text-xs"
            onClick={pin}
            disabled={!query.trim()}
          >
            {t.pinSearchAdd}
          </button>
        </div>
      )}
      {cards.length === 0 ? (
        <p className="text-xs text-zinc-600">{t.contextEmpty}</p>
      ) : (
        cards.map((card) => (
          <div
            key={card.id}
            className="flex items-center gap-2 rounded-lg border border-line px-2 py-1 text-xs"
          >
            <span className="min-w-0 flex-1 truncate">{card.label}</span>
            {onRemove && (
              <button
                type="button"
                className="btn-ghost px-1"
                onClick={() => onRemove(card.id)}
                aria-label={t.delete}
              >
                ×
              </button>
            )}
          </div>
        ))
      )}
    </section>
  );
}

"use client";

import type { ClipBrief } from "@markartland/shared";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";

export interface ClipPlanAssetOption {
  id: string;
  name: string;
  type: string;
  thumbnailUrl?: string | null;
}

export interface ClipPlanOption {
  id: string;
  label: string;
}

export function filterClipPlanAssets(
  assets: readonly ClipPlanAssetOption[],
  query: string,
  type?: string,
): ClipPlanAssetOption[] {
  const needle = query.trim().toLocaleLowerCase();
  return assets.filter((asset) => {
    if (type && asset.type !== type) return false;
    if (!needle) return true;
    return (
      asset.id.toLocaleLowerCase().includes(needle) ||
      asset.name.toLocaleLowerCase().includes(needle)
    );
  });
}

export function paginateClipPlanAssets(
  assets: readonly ClipPlanAssetOption[],
  requestedPage: number,
  pageSize: number,
): {
  items: ClipPlanAssetOption[];
  page: number;
  total: number;
  totalPages: number;
} {
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const total = assets.length;
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  const page = Math.min(Math.max(1, Math.floor(requestedPage)), totalPages);
  const start = (page - 1) * safePageSize;
  return { items: assets.slice(start, start + safePageSize), page, total, totalPages };
}

function toggleId(selected: readonly string[], id: string): string[] {
  return selected.includes(id)
    ? selected.filter((selectedId) => selectedId !== id)
    : [...selected, id];
}

function AssetMultiSelect({
  label,
  assets,
  selectedIds,
  onChange,
}: {
  label: string;
  assets: readonly ClipPlanAssetOption[];
  selectedIds: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const filtered = useMemo(
    () => filterClipPlanAssets(assets, query, label),
    [assets, label, query],
  );
  const paged = useMemo(() => paginateClipPlanAssets(filtered, page, 24), [filtered, page]);

  return (
    <fieldset className="space-y-2 rounded border border-edge bg-surface/40 p-2">
      <legend className="px-1 text-xs font-medium text-zinc-300">{label} assets</legend>
      <input
        className="input w-full text-xs"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setPage(1);
        }}
        placeholder={`Search ${label} assets by id or name`}
        aria-label={`${label} asset search`}
      />
      <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
        {paged.items.map((asset) => {
          const selected = selectedIds.includes(asset.id);
          return (
            <button
              type="button"
              key={asset.id}
              aria-pressed={selected}
              className={`flex min-w-0 items-center gap-1 rounded border p-1 text-left text-[11px] ${
                selected ? "border-accent bg-accent/10 text-white" : "border-edge text-zinc-400"
              }`}
              onClick={() => onChange(toggleId(selectedIds, asset.id))}
            >
              {asset.thumbnailUrl ? (
                <img src={asset.thumbnailUrl} alt="" className="h-7 w-7 rounded object-cover" />
              ) : (
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-zinc-800 text-zinc-500">
                  {asset.name.slice(0, 1)}
                </span>
              )}
              <span className="truncate" title={asset.name}>
                {asset.name}
              </span>
            </button>
          );
        })}
      </div>
      <div className="flex items-center justify-between text-[11px] text-zinc-500">
        <span>
          {paged.total} assets · page {paged.page}/{paged.totalPages}
        </span>
        <span className="flex items-center gap-1">
          <button
            type="button"
            className="btn-ghost p-1"
            aria-label={`Previous ${label} asset page`}
            disabled={paged.page <= 1}
            onClick={() => setPage((current) => current - 1)}
          >
            <ChevronLeft size={13} />
          </button>
          <button
            type="button"
            className="btn-ghost p-1"
            aria-label={`Next ${label} asset page`}
            disabled={paged.page >= paged.totalPages}
            onClick={() => setPage((current) => current + 1)}
          >
            <ChevronRight size={13} />
          </button>
        </span>
      </div>
    </fieldset>
  );
}

export function ClipPlanTable({
  rows,
  assets,
  narrativeStyles,
  sceneStyles,
  hookTypes,
  onChange,
}: {
  rows: ClipBrief[];
  assets: ClipPlanAssetOption[];
  narrativeStyles: ClipPlanOption[];
  sceneStyles: ClipPlanOption[];
  hookTypes: ClipPlanOption[];
  onChange: (rows: ClipBrief[]) => void;
}) {
  const updateRow = (index: number, patch: Partial<ClipBrief>) => {
    onChange(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));
  };

  return (
    <div className="space-y-3" data-testid="clip-plan-table">
      {rows.map((row, index) => (
        <article key={row.id} className="space-y-3 rounded-lg border border-edge bg-panel p-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">Clip {index + 1}</h2>
            <span className="text-xs text-zinc-500">{row.status}</span>
          </div>
          <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-4">
            <label className="space-y-1 text-xs text-zinc-400">
              Title
              <input
                className="input w-full"
                value={row.title}
                onChange={(event) => updateRow(index, { title: event.target.value })}
              />
            </label>
            <label className="space-y-1 text-xs text-zinc-400">
              Narrative style
              <select
                className="input w-full"
                value={row.narrativeStyleId}
                onChange={(event) => updateRow(index, { narrativeStyleId: event.target.value })}
              >
                {narrativeStyles.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs text-zinc-400">
              Scene style
              <select
                className="input w-full"
                value={row.sceneStyleId}
                onChange={(event) => updateRow(index, { sceneStyleId: event.target.value })}
              >
                {sceneStyles.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs text-zinc-400">
              Hook type
              <select
                className="input w-full"
                value={row.hookType}
                onChange={(event) => updateRow(index, { hookType: event.target.value })}
              >
                {hookTypes.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-400">
            <label className="flex items-center gap-1">
              Duration
              <input
                className="input w-20"
                type="number"
                min={1}
                value={row.durationSec}
                onChange={(event) => updateRow(index, { durationSec: Number(event.target.value) })}
              />
              sec
            </label>
            <span>Aspects</span>
            {["16:9", "9:16", "1:1", "4:3", "3:4"].map((aspect) => (
              <label key={aspect} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={row.aspects.includes(aspect as ClipBrief["aspects"][number])}
                  onChange={(event) =>
                    updateRow(index, {
                      aspects: event.target.checked
                        ? [...row.aspects, aspect as ClipBrief["aspects"][number]]
                        : row.aspects.filter((value) => value !== aspect),
                    })
                  }
                />
                {aspect}
              </label>
            ))}
          </div>
          <div className="grid gap-2 lg:grid-cols-2">
            <AssetMultiSelect
              label="character"
              assets={assets}
              selectedIds={row.castAssetIds}
              onChange={(castAssetIds) => updateRow(index, { castAssetIds })}
            />
            <AssetMultiSelect
              label="scene"
              assets={assets}
              selectedIds={row.sceneAssetIds}
              onChange={(sceneAssetIds) => updateRow(index, { sceneAssetIds })}
            />
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            <label className="space-y-1 text-xs text-zinc-400">
              New setting note
              <textarea
                className="input min-h-20 w-full resize-y"
                value={row.newSettingNote}
                onChange={(event) => updateRow(index, { newSettingNote: event.target.value })}
              />
            </label>
            <label className="space-y-1 text-xs text-zinc-400">
              CTA
              <textarea
                className="input min-h-20 w-full resize-y"
                value={row.cta}
                onChange={(event) => updateRow(index, { cta: event.target.value })}
              />
            </label>
          </div>
        </article>
      ))}
    </div>
  );
}

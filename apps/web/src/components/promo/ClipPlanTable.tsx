"use client";

/**
 * 片段计划表：每条配方一张卡，直接编辑标题、叙事 / 场景风格、钩子、时长、画幅与人物 / 场景选材。
 *
 * 数据通道：受控组件——`rows`、`assets` 与三组候选项都由 `PromoPlanningFlow` 传入，改动经 `onChange`
 * 一次性交回整份 `rows`，由父级保存；本组件不发请求、不落库。
 * 字段单位：`durationSec` 是秒，输入下限 1；`aspects` 取值域是 16:9 / 9:16 / 1:1 / 4:3 / 3:4。
 * 边界：配方结构校验在父级完成，这里只编辑已经通过校验的行。
 * 不变量：被 `apps/web/src/lib/i18n/dictionaries.test.ts` 与
 * `apps/web/src/lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描：源码里不得出现硬编码中文文案，
 * 也不得用中文展示名做相等比较。
 */

import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { ClipBrief } from "@markartland/shared";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";

/** 选材面板里的一个资产候选项；`thumbnailUrl` 为 null 时用名称首字占位。 */
export interface ClipPlanAssetOption {
  id: string;
  name: string;
  /** 原始资产类型（character / scene 等）；只用于筛选，不本地化。 */
  type: string;
  thumbnailUrl?: string | null;
}

/** 下拉里的一个选项；`id` 是写回配方的值，`label` 是展示。 */
export interface ClipPlanOption {
  id: string;
  label: string;
}

/**
 * 按类型与关键词筛资产：类型是原始值精确匹配，关键词对 id 与名称做大小写不敏感的子串匹配。
 *
 * 关键词去空白后为空时只按类型筛。
 */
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

/**
 * 把候选切成一页，并把请求页码夹回合法区间。
 *
 * 返回的 `page` 是夹取后的页码（1..totalPages），调用方要用它而不是传入的 `requestedPage`；空列表算 1 页，
 * `pageSize` 小于 1 时按 1 处理。
 */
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

/** 选中集合里加 / 去一个 id；返回新数组，不改入参。 */
function toggleId(selected: readonly string[], id: string): string[] {
  return selected.includes(id)
    ? selected.filter((selectedId) => selectedId !== id)
    : [...selected, id];
}

/**
 * 一个多选面板：搜索框 + 分页网格，人物与场景各用一份实例。
 *
 * `assetType` 是原始资产类型（character / scene），只用于筛选、不本地化；搜索词变化会把页码重置回 1，
 * 避免停在一个已经不存在的页上。
 */
function AssetMultiSelect({
  label,
  assetType,
  assets,
  selectedIds,
  onChange,
}: {
  label: string;
  /** 原始资产类型（character / scene），只用于筛选、不本地化。 */
  assetType: string;
  assets: readonly ClipPlanAssetOption[];
  selectedIds: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const filtered = useMemo(
    () => filterClipPlanAssets(assets, query, assetType),
    [assets, assetType, query],
  );
  // 每页 24 项：网格在两列 / 三列下的固定档位
  const paged = useMemo(() => paginateClipPlanAssets(filtered, page, 24), [filtered, page]);

  return (
    <fieldset className="space-y-2 rounded-lg border border-line bg-surface/40 p-2">
      <legend className="px-1 text-12 font-medium text-fg-muted">
        {interpolateMessage(t.clipPlanAssetFieldset, { label })}
      </legend>
      <input
        className="input w-full text-12"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setPage(1);
        }}
        placeholder={interpolateMessage(t.clipPlanSearchPlaceholder, { label })}
        aria-label={interpolateMessage(t.clipPlanSearchAria, { label })}
      />
      <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
        {paged.items.map((asset) => {
          const selected = selectedIds.includes(asset.id);
          return (
            <button
              type="button"
              key={asset.id}
              aria-pressed={selected}
              className={`flex min-w-0 items-center gap-1 rounded-lg border p-1 text-left text-11 ${
                selected
                  ? "border-accent bg-accent-soft text-fg-heading"
                  : "border-line text-fg-muted"
              }`}
              onClick={() => onChange(toggleId(selectedIds, asset.id))}
            >
              {asset.thumbnailUrl ? (
                <img src={asset.thumbnailUrl} alt="" className="h-7 w-7 rounded-lg object-cover" />
              ) : (
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-chip text-fg-subtle">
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
      <div className="flex items-center justify-between text-11 text-fg-subtle">
        <span>
          {interpolateMessage(t.clipPlanAssetCount, {
            total: paged.total,
            page: paged.page,
            totalPages: paged.totalPages,
          })}
        </span>
        <span className="flex items-center gap-1">
          <button
            type="button"
            className="btn-ghost p-1"
            aria-label={interpolateMessage(t.clipPlanPrevPageAria, { label })}
            disabled={paged.page <= 1}
            onClick={() => setPage((current) => current - 1)}
          >
            <ChevronLeft size={13} />
          </button>
          <button
            type="button"
            className="btn-ghost p-1"
            aria-label={interpolateMessage(t.clipPlanNextPageAria, { label })}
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

/**
 * 渲染片段计划表：每条配方一张可编辑卡。
 *
 * `onChange` 收到替换了被改行的新数组（其他行保持原对象引用），父级按这份完整 `rows` 做版本化保存；
 * 画幅复选框固定为 `ClipBrief` 的五个取值。`rows` 为空时只输出空容器，空态由父级决定。
 */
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
  const { t } = useI18n();
  // 单行改动也整份回传：父级保存的就是完整 rows，不需要 diff
  const updateRow = (index: number, patch: Partial<ClipBrief>) => {
    onChange(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));
  };

  return (
    <div className="space-y-3" data-testid="clip-plan-table">
      {rows.map((row, index) => (
        <article key={row.id} className="space-y-3 rounded-xl border border-line bg-panel p-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-14 font-medium text-fg-heading">
              {interpolateMessage(t.clipPlanClipTitle, { index: index + 1 })}
            </h2>
            <span className="text-12 text-fg-subtle">
              {(t as Record<string, string>)[`clipPlanStatus_${row.status}`] ?? row.status}
            </span>
          </div>
          <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-4">
            <label className="space-y-1 text-12 text-fg-muted">
              {t.clipPlanColTitle}
              <input
                className="input w-full"
                value={row.title}
                onChange={(event) => updateRow(index, { title: event.target.value })}
              />
            </label>
            <label className="space-y-1 text-12 text-fg-muted">
              {t.clipPlanColNarrativeStyle}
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
            <label className="space-y-1 text-12 text-fg-muted">
              {t.clipPlanColSceneStyle}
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
            <label className="space-y-1 text-12 text-fg-muted">
              {t.clipPlanColHookType}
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
          <div className="flex flex-wrap items-center gap-3 text-12 text-fg-muted">
            <label className="flex items-center gap-1">
              {t.clipPlanColDuration}
              <input
                className="input w-20"
                type="number"
                min={1}
                value={row.durationSec}
                onChange={(event) => updateRow(index, { durationSec: Number(event.target.value) })}
              />
              {t.clipPlanDurationUnit}
            </label>
            <span>{t.clipPlanColAspects}</span>
            {/* 画幅取值域固定为 ClipBrief.aspects 的五项，不由服务端下发 */}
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
              label={t.clipPlanAssetsCharacter}
              assetType="character"
              assets={assets}
              selectedIds={row.castAssetIds}
              onChange={(castAssetIds) => updateRow(index, { castAssetIds })}
            />
            <AssetMultiSelect
              label={t.clipPlanAssetsScene}
              assetType="scene"
              assets={assets}
              selectedIds={row.sceneAssetIds}
              onChange={(sceneAssetIds) => updateRow(index, { sceneAssetIds })}
            />
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            <label className="space-y-1 text-12 text-fg-muted">
              {t.clipPlanColNewSettingNote}
              <textarea
                className="input min-h-20 w-full resize-y"
                value={row.newSettingNote}
                onChange={(event) => updateRow(index, { newSettingNote: event.target.value })}
              />
            </label>
            <label className="space-y-1 text-12 text-fg-muted">
              {t.clipPlanColCta}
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

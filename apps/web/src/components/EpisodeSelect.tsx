/**
 * 剧集下拉选择器，同时是它自己宽度的唯一 owner。
 *
 * 数据通道：剧集列表、当前值与变更回调都来自 props，本组件不发请求。
 * 边界：宽度由 `EPISODE_SELECT_LAYOUT` 决定，调用方只能追加额外类，不得再写自己的宽度（历史上页面手写
 * 固定宽把同排控件挤到换行，2026-09-05 收归组件）。
 * 状态集合：列表为空时渲染一个禁用的占位 select，用 `loading` 区分「加载中」与「没有剧集」两种文案；
 * 没有错误态（错误由调用方处理）。
 * 响应式：`min-w-56 max-w-96 flex-1`——填满头部行剩余空间并设上限，避免挤压相邻控件。
 * 动画：无。
 */

import React from "react";

/** 下拉项的最小字段集；`name` 为空时用集号兜底显示。 */
export interface EpisodeSelectOption {
  id: string;
  /** 集号，从 1 开始；`name` 为空时把它格式化成 `EP01` 之类的标签。 */
  episode: number;
  name: string;
}

/**
 * 生成下拉项文案：优先用剧集名（去空白），为空则用两位零填充的集号，例如 `EP03`。
 *
 * 不拼接集号与名称，避免两种来源的信息互相重复。
 */
export function episodeOptionLabel(episode: EpisodeSelectOption): string {
  const name = episode.name.trim();
  return name || `EP${String(episode.episode).padStart(2, "0")}`;
}

/**
 * 剧集选择器的宽度 owner：默认自适应（填满头部行的剩余空间），并设上下限，避免挤压同排控件到换行。
 * 调用方只传额外类，不传自己的宽度。
 */
const EPISODE_SELECT_LAYOUT = "input min-w-56 max-w-96 flex-1";

/**
 * 剧集下拉框的本体。
 *
 * 空列表时仍然渲染一个禁用的 select 占位，这样 `aria-label` 与布局高度都不丢；占位文案优先用
 * `loadingLabel`（加载中）否则用 `emptyLabel`（没有剧集）。默认文案是英文，需要本地化的调用方自己传。
 */
export function EpisodeSelect({
  episodes,
  value,
  onChange,
  className,
  ariaLabel,
  disabled,
  loading,
  loadingLabel = "Loading...",
  emptyLabel = "No episodes",
}: {
  episodes: EpisodeSelectOption[];
  value: string;
  onChange: (episodeId: string) => void;
  className?: string;
  ariaLabel: string;
  disabled?: boolean;
  loading?: boolean;
  /** 加载中显示的文案（调用方给已翻译的字符串）。 */
  loadingLabel?: string;
  /** 没有剧集时显示的文案（调用方给已翻译的字符串）。 */
  emptyLabel?: string;
}) {
  const cls = `${EPISODE_SELECT_LAYOUT}${className ? ` ${className}` : ""}`;
  if (episodes.length === 0) {
    return (
      <select className={cls} disabled aria-label={ariaLabel}>
        <option value="">{loading ? loadingLabel : emptyLabel}</option>
      </select>
    );
  }
  return (
    <select
      className={cls}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      aria-label={ariaLabel}
      disabled={disabled}
    >
      {episodes.map((episode) => (
        <option key={episode.id} value={episode.id}>
          {episodeOptionLabel(episode)}
        </option>
      ))}
    </select>
  );
}

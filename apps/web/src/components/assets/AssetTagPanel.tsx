"use client";

/**
 * 资产与派生资产的标签面板，同一个组件承担「编辑标签」和「按标签筛选」两种用法。
 *
 * 数据通道：全部走 props，本组件不发请求；标签落库由调用方
 *   `apps/web/src/app/p/[projectId]/assets/page.tsx` 的 `onUpdateTags` /
 *   `onUpdateDerivedTags` 负责，编辑成功后由那边失效资产 query。
 * 边界：可用标签集合与交集过滤（与 typeFilter/keyword 一起收窄网格）都在调用方算；
 *   这里只渲染 chip 并上报 toggle/add/remove。
 * 状态：没有 loading/error/permission_denied；唯一的本地状态是新增标签的输入草稿。
 * 响应式：不分 desktop/mobile 档，换行由父容器的 flex-wrap 决定。
 * 动画：只用 CSS 类的 `transition-colors`（输入框聚焦变宽），无 JS 驱动的常驻动画。
 * 不变量：被 `apps/web/src/app/p/[projectId]/assets/visualConsistencyAssets.test.ts` 扫描 `className`
 *   字面量：必须有一个 chip 用 `rounded-full`（pill），且所有 `className` 不得出现其它圆角档。
 */
import { useI18n } from "@/lib/i18n/provider";
import { Plus, X } from "lucide-react";
import React, { useState } from "react";

/**
 * 渲染一组标签 chip：`edit` 模式可增删，`filter` 模式可切换选中。
 *
 * 失败语义：不抛错也不上报错误；空白标签的提交被 `submitDraft` 忽略。
 * 取舍：`edit` 模式的 chip 是纯文本、删除靠尾部 X，不给 chip 本身挂 toggle——
 *   否则会渲染出一个点了没反应的按钮。
 */
/** 所选标签必须同时命中同一条素材；派生素材命中时保留其所在的主卡。 */
export function matchesAssetTags(
  selected: readonly string[],
  base: { tags?: readonly string[] | null },
  derived: readonly { tags?: readonly string[] | null }[] = [],
): boolean {
  const matches = (asset: { tags?: readonly string[] | null }) =>
    selected.every((tag) => asset.tags?.includes(tag));
  return matches(base) || derived.some(matches);
}

export function AssetTagPanel({
  mode,
  tags,
  selected,
  onToggle,
  onAdd,
  onRemove,
  onClear,
}: {
  /** `edit` 编辑当前资产的标签；`filter` 筛选资产网格。 */
  mode: "edit" | "filter";
  /** 要渲染的 chip：`edit` = 该资产的标签；`filter` = 全部可用标签。 */
  tags: string[];
  /** `filter` 模式：已选中的筛选标签（交集）。`edit` 模式传 `[]`；不传则没有 chip 高亮。 */
  selected?: Iterable<string>;
  /** 仅 `filter` 模式：切换一个 chip 会收窄网格。`edit` 模式不传（见组件 JSDoc 的取舍）。 */
  onToggle?: (tag: string) => void;
  /** 仅 `edit` 模式且传了回调时才渲染新增输入框。 */
  onAdd?: (tag: string) => void;
  /** 仅 `edit` 模式渲染 chip 尾部的删除按钮。 */
  onRemove?: (tag: string) => void;
  /** 仅 `filter` 模式、且有选中项时渲染「清除筛选」。 */
  onClear?: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const selectedSet = new Set(selected ?? []);

  /** 提交输入框草稿：去掉首尾空白，空串直接忽略；成功交给 `onAdd` 后清空草稿。 */
  function submitDraft() {
    const tag = draft.trim();
    if (!tag) return;
    onAdd?.(tag);
    setDraft("");
  }

  // 编辑态且还没有标签时单独走空态：显示占位文案，输入框直接跟在文案后面。
  if (mode === "edit" && tags.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-12 text-fg-subtle">
        <span className="shrink-0 whitespace-nowrap">{t.noTags}</span>
        <input
          className="input h-6 w-20 min-w-0 rounded-full px-1.5 text-12 transition-colors duration-fast focus:w-28"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // 输入法选词时的 Enter 不算提交（isComposing 与旧式的 keyCode 229）。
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
          className="btn-ghost btn-xs shrink-0"
          aria-label={t.addTag}
          disabled={!draft.trim()}
          onClick={submitDraft}
        >
          <Plus size={12} aria-hidden="true" />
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
            className={`chip inline-flex max-w-[12rem] items-center gap-1 truncate border ${
              active ? "border-accent bg-accent-soft text-accent-fg" : "border-line text-fg-muted"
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
                className="text-fg-subtle hover:text-fg-heading"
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
            className="input h-6 w-20 min-w-0 rounded-full px-1.5 text-12 transition-colors duration-fast focus:w-28"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // 同空态输入框：输入法组合期间的 Enter 不提交。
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
            className="btn-ghost btn-xs shrink-0"
            aria-label={t.addTag}
            disabled={!draft.trim()}
            onClick={submitDraft}
          >
            <Plus size={12} aria-hidden="true" />
          </button>
        </>
      )}
      {mode === "filter" && onClear && selectedSet.size > 0 && (
        <button type="button" className="btn-ghost btn-xs" onClick={onClear}>
          {t.clearFilter}
        </button>
      )}
    </div>
  );
}

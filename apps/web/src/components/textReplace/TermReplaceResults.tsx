"use client";

/**
 * 术语替换的搜索结果列表：按分组折叠，每个对象一行（复选框 + 标签 + 跳转链接 + 警告 chip），
 * 展开见逐处上下文（命中词删除样式、替换词插入样式并排）。
 *
 * 数据通道：搜索响应的 `items`、查找 / 替换词与客户端选择状态都来自 props，勾选经 `onChange` 交回父级；
 * 本组件不发请求、不持有选择状态，只持有「哪些分组已折叠」这一项纯展示状态。
 * 边界：被阻塞（`blocked`）的对象整体禁用并说明原因，不展示逐处匹配；匹配本身与阻塞判定都来自服务端，
 * 这里不重算。差异色只用成功 / 危险的 soft 语义 token，Dark / Light 同一套类。
 * 状态集合：无 loading / empty / error——这些由父级对话框渲染；传入空数组时不渲染任何分组。
 * 响应式：行内上下文自动换行，窄屏随对话框全屏。键盘：所有复选框与折叠按钮都可 Tab 到达。
 */

import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { TextSearchItem } from "@/lib/server/projectTextSearch";
import {
  type TermSelection,
  fieldKey,
  groupItems,
  groupSelectionState,
  objectPagePath,
  objectSelectionState,
  toggleGroup,
  toggleMatch,
  toggleObject,
} from "@/lib/termReplaceSelection";
import { ChevronDown, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

export interface TermReplaceResultsProps {
  projectId: string;
  items: readonly TextSearchItem[];
  find: string;
  replace: string;
  selection: TermSelection;
  onChange: (next: TermSelection) => void;
}

/** 三态复选框：`some` 用原生 indeterminate，读屏会播报「部分选中」。 */
function TriCheckbox({
  state,
  label,
  disabled,
  onChange,
}: {
  state: "none" | "some" | "all";
  label: string;
  disabled?: boolean;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "some";
  }, [state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="h-4 w-4 shrink-0"
      aria-label={label}
      checked={state === "all"}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

export function TermReplaceResults({
  projectId,
  items,
  find,
  replace,
  selection,
  onChange,
}: TermReplaceResultsProps) {
  const { t } = useI18n();
  /** 动态键（分组名、阻塞原因、字段标签）取词：字典缺键时回退给定文本，不显示 undefined。 */
  const text = (key: string, fallback = "") => (t as Record<string, string>)[key] ?? fallback;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  const toggleCollapsed = (group: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });

  return (
    <div className="space-y-3">
      {groupItems(items).map(({ group, items: groupItemsList }) => {
        const isCollapsed = collapsed.has(group);
        const groupLabel = text(`termReplaceGroup_${group}`, group);
        const selectableCount = groupItemsList.filter((item) => !item.blocked).length;
        return (
          <section key={group} aria-label={groupLabel} className="space-y-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-icon"
                aria-expanded={!isCollapsed}
                aria-label={groupLabel}
                onClick={() => toggleCollapsed(group)}
              >
                {isCollapsed ? (
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
              <TriCheckbox
                state={groupSelectionState(selection, groupItemsList)}
                label={`${t.termReplaceSelectGroup}: ${groupLabel}`}
                disabled={selectableCount === 0}
                onChange={() => onChange(toggleGroup(selection, groupItemsList))}
              />
              <h3 className="text-13 font-medium text-fg-heading">{groupLabel}</h3>
              <span className="text-12 text-fg-subtle">{groupItemsList.length}</span>
            </div>
            {isCollapsed ? null : (
              <ul className="space-y-2 pl-8">
                {groupItemsList.map((item) => (
                  <li
                    key={`${item.objectKind}:${item.objectId}`}
                    className="space-y-1 rounded-lg border border-line p-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <TriCheckbox
                        state={objectSelectionState(selection, item)}
                        label={item.objectLabel}
                        disabled={Boolean(item.blocked)}
                        onChange={() => onChange(toggleObject(selection, item))}
                      />
                      <span className="min-w-0 flex-1 truncate text-13 text-fg-heading">
                        {item.objectLabel}
                      </span>
                      {item.warnings.length > 0 ? (
                        <span className="chip bg-status-warning-soft text-status-warning-fg">
                          {t.termReplaceWarning_unreplaceable}
                        </span>
                      ) : null}
                      <Link
                        href={`/p/${encodeURIComponent(projectId)}/${objectPagePath(item.objectKind)}`}
                        className="text-12 text-fg-muted underline"
                        aria-label={`${t.termReplaceOpenItem}: ${item.objectLabel}`}
                      >
                        {t.termReplaceOpenItem}
                      </Link>
                    </div>
                    {item.blocked ? (
                      <p className="text-12 text-fg-subtle">
                        {text(`termReplaceBlocked_${item.blocked}`)}
                      </p>
                    ) : (
                      item.fields
                        .filter((field) => field.matches.length > 0)
                        .map((field) => (
                          <div key={fieldKey(item, field)} className="space-y-1">
                            <p className="text-11 uppercase tracking-wider text-fg-subtle">
                              {text(
                                field.fieldLabelKey,
                                field.ref.fieldId.split(".").at(-1) ?? field.ref.fieldId,
                              )}
                              {" · "}
                              {interpolateMessage(t.termReplaceMatchesInItem, {
                                count: field.matches.length,
                              })}
                            </p>
                            <ul className="space-y-1">
                              {field.matches.map((match) => {
                                const picked = selection[fieldKey(item, field)]?.includes(
                                  match.index,
                                );
                                return (
                                  <li key={match.index}>
                                    <label className="flex cursor-pointer items-start gap-2 text-13 text-fg">
                                      <input
                                        type="checkbox"
                                        className="mt-0.5 h-4 w-4 shrink-0"
                                        aria-label={`${match.before}${find}${match.after}`}
                                        checked={Boolean(picked)}
                                        onChange={() =>
                                          onChange(toggleMatch(selection, item, field, match.index))
                                        }
                                      />
                                      <span className="min-w-0 break-words">
                                        <span className="text-fg-muted">{match.before}</span>
                                        <del className="rounded-mark bg-status-danger-soft text-status-danger-fg line-through">
                                          {find}
                                        </del>
                                        {replace ? (
                                          <ins className="rounded-mark bg-status-success-soft text-status-success-fg no-underline">
                                            {replace}
                                          </ins>
                                        ) : null}
                                        <span className="text-fg-muted">{match.after}</span>
                                      </span>
                                    </label>
                                  </li>
                                );
                              })}
                            </ul>
                          </div>
                        ))
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

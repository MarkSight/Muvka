"use client";

/**
 * 编辑区上方的改写入口条：按当前选区档位显示一句说明和一个改写按钮。
 *
 * UI owner：档位提示与改写触发；档位判定归 `classifyRewriteScope`（见 `rewriteTierPolicy.ts`），
 * 改写请求的处理归调用方（`MarkdownEditor` 转给 `rewrite.onRequest`）。
 * 渲染状态：`scope === "none"`（没有选区或选区不可改写）时整条不渲染，不占位。
 * 响应式：单行横排，无断点分支；无动画。
 */
import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import type { RewriteScope } from "./rewriteTierPolicy";

/**
 * 渲染改写入口条。
 *
 * 只把档位（不会是 `none`）原样回传给 `onRequest`，请求什么改写由调用方决定。
 */
export function SelectionToolbar({
  scope,
  onRequest,
}: {
  scope: RewriteScope;
  onRequest: (scope: Exclude<RewriteScope, "none">) => void;
}) {
  const { t } = useI18n();
  if (scope === "none") return null;
  const label =
    scope === "word"
      ? t.rewriteScopeWord
      : scope === "sentence"
        ? t.rewriteScopeSentence
        : t.rewriteScopeParagraph;
  return (
    <div
      className="flex items-center gap-1 rounded-full border border-line bg-panel p-1"
      role="toolbar"
    >
      <span className="px-1 text-10 text-fg-subtle">{label}</span>
      <button
        type="button"
        className="btn-ghost px-2 py-1 text-12"
        onClick={() => onRequest(scope)}
      >
        {t.rewriteAccept}
      </button>
    </div>
  );
}

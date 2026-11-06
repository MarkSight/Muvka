"use client";

/**
 * 分镜表上的参考建议徽标与 Popover（D-807）：
 * 只在有待处理建议时挂在分镜表行；显示「参考建议」chip，
 * 点击弹出 popover：代表帧、逐字段「当前 → 建议」、单字段「采纳」/「忽略」、底部「全部采纳」。
 * 单字段采纳带 toast 撤销（5 s）；全部采纳先弹带分镜数量的确认对话框。
 *
 * 数据通道：制作页分镜表行 → 本组件 → `onResolve` / `onRevert`。
 * 视觉规范：底色 `--mal-accent-soft`，字色 `--mal-accent-fg`（信息语义 token）。
 */

import type { SuggestionField } from "@/lib/client/referenceBreakdowns";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { Check, CheckCheck, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface SuggestionRowItem {
  id: string;
  storyboardId?: string;
  breakdownId?: string;
  breakdownTitle?: string;
  shotId?: string;
  keyframeUrl?: string | null;
  current: Record<string, unknown>;
  suggested: Record<string, unknown>;
  baseline?: Record<string, unknown>;
  fieldStates: Record<string, string>;
}

export interface ResolveItemPayload {
  suggestionId: string;
  adopt: SuggestionField[];
  dismiss: SuggestionField[];
}

export function StoryboardSuggestionBadge({
  suggestions,
  onResolve,
  onRevert,
}: {
  suggestions: SuggestionRowItem[];
  onResolve?: (items: ResolveItemPayload[]) => void;
  onRevert?: (suggestionId: string, fields: SuggestionField[]) => void;
}) {
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [undoToast, setUndoToast] = useState<{
    suggestionId: string;
    fields: SuggestionField[];
  } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);

  // 待处理建议过滤：至少有一个字段状态为 pending
  const pendingSuggestions = suggestions.filter((s) => {
    return Object.values(s.fieldStates).some((state) => state === "pending");
  });

  // 点击外部关闭 popover
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        setShowConfirm(false);
      }
    }
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      return () => document.removeEventListener("mousedown", handleClickOutside);
    }
  }, [isOpen]);

  // 5 秒自动关闭撤销 toast
  useEffect(() => {
    if (!undoToast) return;
    const timer = setTimeout(() => {
      setUndoToast(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [undoToast]);

  if (pendingSuggestions.length === 0) {
    return null;
  }

  const handleAdoptSingle = (suggestionId: string, field: SuggestionField) => {
    onResolve?.([{ suggestionId, adopt: [field], dismiss: [] }]);
    setUndoToast({ suggestionId, fields: [field] });
  };

  const handleDismissSingle = (suggestionId: string, field: SuggestionField) => {
    onResolve?.([{ suggestionId, adopt: [], dismiss: [field] }]);
  };

  const handleConfirmAdoptAll = () => {
    const items: ResolveItemPayload[] = pendingSuggestions.map((s) => {
      const pendingFields = Object.entries(s.fieldStates)
        .filter(([_, state]) => state === "pending")
        .map(([f]) => f as SuggestionField);
      return {
        suggestionId: s.id,
        adopt: pendingFields,
        dismiss: [],
      };
    });
    onResolve?.(items);
    setShowConfirm(false);
    setIsOpen(false);
  };

  const fieldKeys: SuggestionField[] = ["shotSize", "cameraMovement", "durationSec"];

  const formatFieldValue = (val: unknown, field: string): string => {
    if (val == null || val === "") return "—";
    if (field === "durationSec") {
      return `${Number(val).toFixed(1)}s`;
    }
    if (field === "durationMs") {
      return `${(Number(val) / 1000).toFixed(1)}s`;
    }
    return String(val);
  };

  const fieldLabel = (f: string): string => {
    switch (f) {
      case "shotSize":
        return t.breakdown_field_shotSize;
      case "cameraMovement":
        return t.breakdown_field_cameraMovement;
      case "durationSec":
      case "durationMs":
        return t.breakdown_field_durationMs;
      default:
        return f;
    }
  };

  return (
    <div ref={containerRef} className="relative inline-block">
      {/* 徽标按钮 */}
      <button
        type="button"
        onClick={() => {
          setIsOpen((prev) => !prev);
          setShowConfirm(false);
        }}
        className="chip cursor-pointer bg-[var(--mal-accent-soft)] text-11 font-medium text-[var(--mal-accent-fg)] hover:opacity-90"
        title={t.suggestion_badge}
      >
        {t.suggestion_badge}
      </button>

      {/* Popover 内容 */}
      {isOpen && (
        <div className="absolute left-0 top-full z-popover mt-1.5 w-80 rounded-xl border border-line bg-panel p-3 text-fg">
          <div className="flex items-center justify-between border-b border-line pb-2">
            <h4 className="text-12 font-semibold">{t.suggestion_badge}</h4>
            <button
              type="button"
              onClick={() => setIsOpen(false)}
              className="rounded-lg p-1 text-fg-muted hover:bg-hover-panel hover:text-fg"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="max-h-80 space-y-3 overflow-y-auto py-2 text-12">
            {pendingSuggestions.map((suggestion) => {
              // 提取该建议中所有有 pending 的字段
              const availableFields = Object.keys(suggestion.fieldStates).filter(
                (f) => suggestion.fieldStates[f] === "pending",
              );

              return (
                <div
                  key={suggestion.id}
                  className="space-y-2 rounded-lg border border-line bg-canvas p-2.5"
                >
                  <div className="flex items-center gap-2">
                    {suggestion.keyframeUrl && (
                      <img
                        src={suggestion.keyframeUrl}
                        alt="Keyframe"
                        className="h-9 w-14 rounded-lg object-cover border border-line"
                      />
                    )}
                    {suggestion.breakdownTitle && (
                      <span className="truncate text-11 font-medium text-fg-muted">
                        {suggestion.breakdownTitle}
                      </span>
                    )}
                  </div>

                  <div className="space-y-1.5 pt-1">
                    {availableFields.map((field) => {
                      const curVal = formatFieldValue(suggestion.current[field], field);
                      const sugVal = formatFieldValue(suggestion.suggested[field], field);

                      return (
                        <div
                          key={field}
                          className="flex items-center justify-between gap-1.5 rounded-lg bg-panel px-2 py-1"
                        >
                          <div className="min-w-0 flex-1">
                            <span className="text-10 text-fg-subtle">{fieldLabel(field)}:</span>
                            <div className="truncate text-11">
                              <span className="text-fg-muted">{curVal}</span>
                              <span className="mx-1 text-fg-subtle">→</span>
                              <span className="font-medium text-fg">{sugVal}</span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                handleAdoptSingle(suggestion.id, field as SuggestionField)
                              }
                              className="rounded-lg bg-[var(--mal-accent-soft)] px-1.5 py-0.5 text-10 font-medium text-[var(--mal-accent-fg)] hover:opacity-90"
                              title={t.suggestion_adopt}
                            >
                              {t.suggestion_adopt}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleDismissSingle(suggestion.id, field as SuggestionField)
                              }
                              className="rounded-lg bg-chip px-1.5 py-0.5 text-10 text-fg-muted hover:bg-hover-panel"
                              title={t.suggestion_dismiss}
                            >
                              {t.suggestion_dismiss}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          {/* 确认全部采纳视图 */}
          {showConfirm ? (
            <div className="border-t border-line pt-2 text-12">
              <p className="text-fg-muted">
                {interpolateMessage(t.suggestion_batchConfirm, {
                  count: pendingSuggestions.length,
                })}
              </p>
              <div className="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowConfirm(false)}
                  className="button-secondary px-2 py-1 text-11"
                >
                  {t.cancel}
                </button>
                <button
                  type="button"
                  onClick={handleConfirmAdoptAll}
                  className="button-primary px-2 py-1 text-11 font-medium"
                >
                  {t.confirmAction}
                </button>
              </div>
            </div>
          ) : (
            <div className="border-t border-line pt-2">
              <button
                type="button"
                onClick={() => setShowConfirm(true)}
                className="button-secondary flex w-full items-center justify-center gap-1 py-1 text-12 font-medium"
              >
                <CheckCheck className="h-3.5 w-3.5" />
                <span>{t.suggestion_adoptAll}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* 撤销 Toast */}
      {undoToast && onRevert && (
        <div className="fixed bottom-4 right-4 z-toast flex items-center gap-3 rounded-lg border border-line bg-panel p-3 text-13 text-fg">
          <span>{t.suggestion_reverted}</span>
          <button
            type="button"
            onClick={() => {
              onRevert(undoToast.suggestionId, undoToast.fields);
              setUndoToast(null);
            }}
            className="flex items-center gap-1 font-medium text-accent hover:underline"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{t.suggestion_undo}</span>
          </button>
        </div>
      )}
    </div>
  );
}

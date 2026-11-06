/**
 * 画布节点搜索结果浮层（D-1106）。
 *
 * 约束与原因：
 * 1. 关系图视图下在搜索框下方弹出，提供 role="listbox" 语义；
 * 2. 支持 ↑/↓ 切换高亮项、Enter 定位当前项、Esc 清空并关闭；
 * 3. 搜索结果无匹配时展示 canvasSearchNoResults；
 * 4. 底部显示操作提示（canvasSearchHint），样式严格遵循语义 token。
 */
import { useI18n } from "@/lib/i18n/provider";
import type React from "react";
import type { CanvasSearchResult } from "./canvasNodeSearch";

export interface CanvasSearchResultsProps {
  results: CanvasSearchResult[];
  selectedIndex: number;
  onSelect: (result: CanvasSearchResult) => void;
  onClose?: () => void;
  className?: string;
  style?: React.CSSProperties;
}

export function CanvasSearchResults({
  results,
  selectedIndex,
  onSelect,
  onClose: _onClose,
  className = "",
  style,
}: CanvasSearchResultsProps) {
  const { t } = useI18n();

  return (
    <div
      // biome-ignore lint/a11y/useSemanticElements: custom canvas dropdown listbox
      role="listbox"
      tabIndex={-1}
      aria-label={t.canvasSearchResults}
      data-testid="canvas-search-results"
      className={`absolute left-0 top-full z-40 mt-1.5 w-72 max-h-80 overflow-y-auto rounded-xl border border-line bg-raised p-1.5 shadow-menu text-body animate-in fade-in zoom-in-95 ${className}`}
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {results.length === 0 ? (
        <div className="px-3 py-4 text-center text-12 text-fg-subtle">
          {t.canvasSearchNoResults}
        </div>
      ) : (
        <div className="flex flex-col gap-0.5">
          {results.map((item, index) => {
            const isSelected = index === selectedIndex;
            return (
              <button
                key={item.nodeId}
                type="button"
                // biome-ignore lint/a11y/useSemanticElements: custom option element
                role="option"
                aria-selected={isSelected}
                data-testid={`canvas-search-result-${item.nodeId}`}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-12 transition ${
                  isSelected ? "bg-hover-on-panel text-fg font-medium" : "text-fg hover:bg-hover"
                }`}
                onClick={() => onSelect(item)}
              >
                <div className="flex min-w-0 items-center gap-1.5 truncate">
                  {item.index && (
                    <span className="shrink-0 rounded-lg bg-chip px-1 py-0.5 text-10 font-mono text-fg-subtle">
                      {item.index}
                    </span>
                  )}
                  <span className="truncate">{item.label}</span>
                </div>
                <span className="shrink-0 text-10 text-fg-subtle">{item.kindLabel}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="mt-1 border-t border-line px-2 pt-1.5 pb-0.5 text-10 text-fg-subtle">
        {t.canvasSearchHint}
      </div>
    </div>
  );
}

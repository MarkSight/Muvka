/**
 * 画布图片粘贴资产类型选择轻浮层（D-1104 / §5 R-4）。
 *
 * 约束与原因：
 * 1. 粘贴或拖入图片时在落点弹出，提供角色/场景/道具三选一；
 * 2. 默认高亮项记住本浏览器上次选择（localStorage），读不到时兜底为道具（prop）；
 * 3. 键盘无障碍：Enter 提交当前高亮项、Esc 取消整次粘贴（不上传）；支持方向键切换高亮项；
 * 4. 遵守轻浮层规范，所有样式只用语义 token。
 */
import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useEffect, useState } from "react";

export type PasteAssetType = "character" | "scene" | "prop";

const STORAGE_KEY = "canvas:lastPasteAssetType";
const ASSET_TYPES: readonly PasteAssetType[] = ["character", "scene", "prop"];

/** 读取本浏览器上次的选择，失败或不合法时返回默认值 "prop"。 */
function loadLastChoice(): PasteAssetType {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "character" || saved === "scene" || saved === "prop") {
      return saved;
    }
  } catch {
    // 禁用 localStorage 时静默回退
  }
  return "prop";
}

/** 写入用户的最新选择。 */
function saveChoice(choice: PasteAssetType) {
  try {
    localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // 禁用 localStorage 时静默忽略
  }
}

export interface CanvasPasteTypePickerProps {
  anchor: { x: number; y: number };
  onSelect: (type: PasteAssetType) => void;
  onCancel: () => void;
}

export function CanvasPasteTypePicker({ anchor, onSelect, onCancel }: CanvasPasteTypePickerProps) {
  const { t } = useI18n();
  const [activeType, setActiveType] = useState<PasteAssetType>(loadLastChoice);

  const handleConfirm = useCallback(
    (type: PasteAssetType) => {
      saveChoice(type);
      onSelect(type);
    },
    [onSelect],
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        onCancel();
        return;
      }
      if (e.key === "Enter") {
        e.stopPropagation();
        e.preventDefault();
        handleConfirm(activeType);
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.stopPropagation();
        e.preventDefault();
        setActiveType((prev) => {
          const idx = ASSET_TYPES.indexOf(prev);
          const nextIdx = (idx - 1 + ASSET_TYPES.length) % ASSET_TYPES.length;
          return ASSET_TYPES[nextIdx] ?? "prop";
        });
      } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.stopPropagation();
        e.preventDefault();
        setActiveType((prev) => {
          const idx = ASSET_TYPES.indexOf(prev);
          const nextIdx = (idx + 1) % ASSET_TYPES.length;
          return ASSET_TYPES[nextIdx] ?? "prop";
        });
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [activeType, handleConfirm, onCancel]);

  const labels: Record<PasteAssetType, string> = {
    character: t.assetCategoryCharacter,
    scene: t.assetCategoryScene,
    prop: t.assetCategoryProp,
  };

  return (
    <div
      data-testid="paste-type-picker"
      // biome-ignore lint/a11y/useSemanticElements: lightweight canvas popover
      role="dialog"
      aria-label={t.canvasPasteTypeTitle}
      className="absolute z-30 flex flex-col gap-2 rounded-xl border border-line bg-raised p-2.5 shadow-menu text-body animate-in fade-in zoom-in-95"
      style={{ left: anchor.x, top: anchor.y }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="px-1 text-11 font-medium text-fg-subtle">{t.canvasPasteTypeTitle}</div>
      <div
        className="flex items-center gap-1.5"
        // biome-ignore lint/a11y/useSemanticElements: button group container
        role="group"
      >
        {ASSET_TYPES.map((type) => {
          const isSelected = activeType === type;
          return (
            <button
              key={type}
              type="button"
              className={`rounded-lg px-2.5 py-1 text-12 transition ${
                isSelected
                  ? "btn btn-primary"
                  : "btn-ghost text-fg-subtle hover:text-fg hover:bg-hover"
              }`}
              onClick={() => handleConfirm(type)}
            >
              {labels[type]}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 画布纯文本备注卡（D-1104 / T-E06-F05-095 owner）。
 *
 * 约束与原因：
 * 1. kind === "note" 时渲染，仅给用户自己查看，不对任何 Agent / provider 可见；
 * 2. 固定宽 CANVAS_NODE_BASE_WIDTH（168px），高度随文本自适应（最多显示 12 行，溢出渐隐）；
 * 3. 左侧 2px 边框使用登记分类色 kind-text（--mal-kind-text），底色 bg-raised；
 * 4. 双击进入编辑态，Cmd/Ctrl+Enter 或失焦自动保存，Esc 放弃修改；
 * 5. 全流程遵守设计规范与暗黑/明亮双模式，只用语义 token。
 */
import { useI18n } from "@/lib/i18n/provider";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { CANVAS_NODE_BASE_WIDTH } from "./canvasGraph";

export interface CanvasNoteCardProps {
  id: string;
  noteId: string;
  text: string;
  selected: boolean;
  onSelect: (modifiers: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => void;
  onUpdateText: (newText: string) => Promise<void> | void;
  onDelete?: () => void;
  onPointerDown?: (event: React.PointerEvent<HTMLDivElement>) => void;
  style?: React.CSSProperties;
  className?: string;
}

export function CanvasNoteCard({
  id,
  noteId: _noteId,
  text,
  selected,
  onSelect,
  onUpdateText,
  onDelete: _onDelete,
  onPointerDown,
  style,
  className = "",
}: CanvasNoteCardProps) {
  const { t } = useI18n();
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const cancelledRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    if (!isEditing) {
      setDraft(text);
      draftRef.current = text;
    }
  }, [text, isEditing]);

  useEffect(() => {
    if (isEditing) {
      cancelledRef.current = false;
      textareaRef.current?.focus();
      textareaRef.current?.select();
    }
  }, [isEditing]);

  const handleSave = useCallback(async () => {
    if (cancelledRef.current) return;
    cancelledRef.current = true;
    const currentDraft = draftRef.current;
    const trimmed = currentDraft.trim();
    setIsEditing(false);
    if (trimmed && trimmed !== text) {
      await onUpdateText(trimmed);
    } else {
      setDraft(text);
    }
  }, [text, onUpdateText]);

  const handleCancel = useCallback(() => {
    cancelledRef.current = true;
    setDraft(text);
    draftRef.current = text;
    setIsEditing(false);
  }, [text]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      handleCancel();
      return;
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.stopPropagation();
      e.preventDefault();
      void handleSave();
    }
  };

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: node selection is managed via canvas pointer and keyboard navigation
    <div
      data-canvas-node={id}
      data-testid="canvas-note-card"
      className={`group relative select-none rounded-xl border border-line bg-raised p-3 text-body transition border-l-2 border-l-kind-text ${
        selected ? "border-accent ring-1 ring-accent" : "hover:border-line-hover"
      } ${className}`}
      style={{
        width: CANVAS_NODE_BASE_WIDTH,
        ...style,
      }}
      onPointerDown={isEditing ? (e) => e.stopPropagation() : onPointerDown}
      onClick={(e) => {
        if (!isEditing) {
          onSelect({ shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey });
        }
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        setIsEditing(true);
      }}
    >
      {isEditing ? (
        <textarea
          ref={textareaRef}
          data-testid="canvas-note-textarea"
          className="w-full resize-none rounded-lg bg-panel p-1.5 text-12 leading-relaxed text-body outline-none ring-1 ring-accent placeholder:text-fg-subtle"
          rows={Math.min(12, Math.max(3, draft.split("\n").length))}
          value={draft}
          placeholder={t.canvasNotePlaceholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={() => void handleSave()}
          onPointerDown={(e) => e.stopPropagation()}
        />
      ) : (
        <div className="relative">
          <p className="line-clamp-[12] whitespace-pre-wrap break-words text-12 leading-relaxed text-body">
            {text}
          </p>
        </div>
      )}
    </div>
  );
}

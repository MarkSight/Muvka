"use client";

import { MarkdownView } from "@/components/MarkdownView";
import { MentionTextarea } from "@/components/MentionTextarea";
import { StreamingTextView } from "@/components/StreamingOutput";
import { useI18n } from "@/lib/i18n/provider";
import { Pencil } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

function comparableTitle(value: string) {
  return value
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*/g, "")
    .replace(/[:\uFF1A]/g, ":")
    .replace(/\s+/g, " ")
    .trim();
}

function withoutDuplicateLeadingTitle(content: string, title?: string) {
  const normalizedTitle = title?.trim();
  if (!normalizedTitle) return content;

  const lines = content.split(/\r?\n/);
  const firstContentLine = lines.findIndex((line) => line.trim());
  if (firstContentLine === -1) return content;

  const firstLine = lines[firstContentLine]?.trim() ?? "";
  if (comparableTitle(firstLine) !== comparableTitle(normalizedTitle)) return content;

  const nextLines = [...lines];
  nextLines.splice(firstContentLine, 1);
  return nextLines.join("\n").replace(/^\s*\n/, "");
}

/**
 * View-first markdown editor. The saved document renders as formatted
 * markdown; the Edit button switches to a plain textarea, and Save (or
 * Cancel / Escape) returns to the rendered view. The draft is seeded only on
 * entering edit mode, so background refetches never clobber in-progress edits.
 */
export function MarkdownEditor({
  content,
  onSave,
  saving = false,
  title,
  heading,
  titlePlaceholder,
  heightClass = "min-h-[55vh]",
  toolbar,
  viewToolbar,
  mentionProjectId,
  streaming,
}: {
  /** saved markdown from the server (view-mode source of truth) */
  content: string;
  onSave: (next: { content: string; title?: string }) => Promise<unknown> | unknown;
  saving?: boolean;
  /** optional editable title shown above the document (e.g. episode name) */
  title?: string;
  /** optional read-only heading shown above untitled workspace documents */
  heading?: string;
  titlePlaceholder?: string;
  heightClass?: string;
  /** extra controls rendered in the header row (version chip, delete, etc.) */
  toolbar?: ReactNode;
  /** controls available only in saved-content view mode, never beside an unsaved draft */
  viewToolbar?: ReactNode;
  /** when provided, typing @ opens project asset mention suggestions */
  mentionProjectId?: string;
  /** when active, render live streaming text read-only instead of the saved doc */
  streaming?: { text: string; active: boolean };
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const headingText = title ?? heading;

  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  const enterEdit = () => {
    setDraft(content);
    setDraftTitle(title ?? "");
    setEditing(true);
  };

  const save = async () => {
    try {
      await onSave({ content: draft, ...(title !== undefined ? { title: draftTitle } : {}) });
      setEditing(false);
    } catch {
      // Keep editing so the draft survives a failed save.
    }
  };

  // While generating, the document is read-only: show the live stream (falling
  // back to the saved content before the first token) with no Edit affordance.
  if (streaming?.active && !editing) {
    return (
      <div className={`panel result-surface p-4 ${heightClass}`}>
        {headingText && (
          <div className="mb-3 border-b border-edge pb-2">
            <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-white">
              {headingText}
            </h2>
          </div>
        )}
        <StreamingTextView text={streaming.text || content} />
      </div>
    );
  }

  if (!editing) {
    const displayContent = withoutDuplicateLeadingTitle(content, title);

    return (
      <div className={`panel result-surface p-4 ${heightClass}`}>
        <div className="mb-3 flex items-center gap-3 border-b border-edge pb-2">
          {headingText && (
            <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-white">
              {headingText}
            </h2>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button
              type="button"
              className="btn-ghost flex items-center gap-1 px-2 py-1 text-xs text-zinc-500"
              onClick={enterEdit}
            >
              <Pencil size={12} />
              {t.edit}
            </button>
            {viewToolbar}
            {toolbar}
          </div>
        </div>
        {displayContent.trim() ? (
          <MarkdownView content={displayContent} />
        ) : (
          <p className="text-sm text-zinc-500">
            {t.empty} - {t.clickToEdit}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        {title !== undefined ? (
          <input
            className="input flex-1"
            placeholder={titlePlaceholder}
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
          />
        ) : (
          headingText && (
            <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-white">
              {headingText}
            </h2>
          )
        )}
        <div className="ml-auto flex items-center gap-2">
          {toolbar}
          <button
            type="button"
            className="btn-ghost"
            disabled={saving}
            onClick={() => setEditing(false)}
          >
            {t.cancel}
          </button>
          <button type="button" className="btn" disabled={saving} onClick={save}>
            {t.save}
          </button>
        </div>
      </div>
      {mentionProjectId ? (
        <MentionTextarea
          projectId={mentionProjectId}
          value={draft}
          onChange={setDraft}
          className={`input w-full font-mono text-xs leading-relaxed ${heightClass}`}
          placeholder={t.empty}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
          }}
        />
      ) : (
        <textarea
          ref={textareaRef}
          className={`input w-full font-mono text-xs leading-relaxed ${heightClass}`}
          placeholder={t.empty}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
          }}
        />
      )}
    </div>
  );
}

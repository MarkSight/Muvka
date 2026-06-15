"use client";

import { MarkdownView } from "@/components/MarkdownView";
import { MentionTextarea } from "@/components/MentionTextarea";
import { useI18n } from "@/lib/i18n/provider";
import { Pencil } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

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
  titlePlaceholder,
  heightClass = "min-h-[55vh]",
  toolbar,
  mentionProjectId,
}: {
  /** saved markdown from the server (view-mode source of truth) */
  content: string;
  onSave: (next: { content: string; title?: string }) => Promise<unknown> | unknown;
  saving?: boolean;
  /** optional editable title shown above the document (e.g. episode name) */
  title?: string;
  titlePlaceholder?: string;
  heightClass?: string;
  /** extra controls rendered in the header row (version chip, delete …) */
  toolbar?: ReactNode;
  /** when provided, typing @ opens project asset mention suggestions */
  mentionProjectId?: string;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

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
      // keep editing — the draft must survive a failed save
    }
  };

  if (!editing) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-end gap-2">{toolbar}</div>
        <div className={`panel group relative p-4 ${heightClass}`}>
          <button
            type="button"
            className="btn-ghost absolute right-2 top-2 flex items-center gap-1 px-2 py-1 text-xs text-zinc-500 opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
            onClick={enterEdit}
          >
            <Pencil size={12} />
            {t.edit}
          </button>
          {title !== undefined && title && (
            <h2 className="mb-3 border-b border-edge pb-2 text-base font-semibold text-white">
              {title}
            </h2>
          )}
          {content.trim() ? (
            <MarkdownView content={content} />
          ) : (
            <p className="text-sm text-zinc-500">
              {t.empty} — {t.clickToEdit}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        {title !== undefined && (
          <input
            className="input flex-1"
            placeholder={titlePlaceholder}
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
          />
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

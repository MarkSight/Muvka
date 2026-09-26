"use client";

import { GhostTextOverlay } from "@/components/GhostTextOverlay";
import { InlineDiffSpan } from "@/components/InlineDiffSpan";
import { MarkdownView } from "@/components/MarkdownView";
import { MentionTextarea } from "@/components/MentionTextarea";
import { RewriteIsolationCard } from "@/components/RewriteIsolationCard";
import { SelectionToolbar } from "@/components/SelectionToolbar";
import { StreamingTextView } from "@/components/StreamingOutput";
import type { GenerationContextView } from "@/components/generationContextPanel";
import { GenerationContextPanel } from "@/components/generationContextPanelUI";
import {
  type StreamingTargetRange,
  mergeStreamedRegion,
  resolveStreamingRegion,
} from "@/components/markdownEditorStreamingRegion";
import { type RewriteScope, classifyRewriteScope } from "@/components/rewriteTierPolicy";
import type { RewriteCandidate } from "@/components/rewriteWritebackState";
import { useI18n } from "@/lib/i18n/provider";
import { Pencil } from "lucide-react";
import React, {
  type ComponentProps,
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useRef,
  useState,
} from "react";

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

export interface MarkdownRewriteSuggestion {
  scope: Exclude<RewriteScope, "none">;
  before: string;
  after: string;
  candidate?: RewriteCandidate;
  candidates?: RewriteCandidate[];
  anchorRect?: { top: number; left: number; bottom?: number; width?: number; height?: number };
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
  rewrite,
  generationContext,
  draftState,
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
  streaming?: {
    text: string;
    active: boolean;
    targetRange?: StreamingTargetRange;
    baseContent?: string;
  };
  rewrite?: {
    suggestion?: MarkdownRewriteSuggestion;
    onRequest?: (scope: Exclude<RewriteScope, "none">) => void;
    onAccept?: (text: string) => void;
    onReject?: () => void;
    onStoreOnly?: (text: string) => void;
    onDiscard?: () => void;
  };
  generationContext?: {
    view: GenerationContextView;
    visible?: boolean;
    onVisibleChange?: (visible: boolean) => void;
  };
  /**
   * D-008: lift the draft (and edit mode) into the parent so switching tabs or
   * containers can preserve an unsaved draft. When provided the internal
   * state mirrors this contract: `value` seeds the textarea, `onChange`
   * reports every keystroke, `onEditingChange` reports entering/leaving edit
   * mode. A failed save keeps editing — the parent keeps the draft too.
   */
  draftState?: {
    value: string;
    editing: boolean;
    onChange: (value: string) => void;
    onEditingChange: (editing: boolean) => void;
  };
}) {
  const { t } = useI18n();
  const [internalEditing, setInternalEditing] = useState(false);
  const [internalDraft, setInternalDraft] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [selectedScope, setSelectedScope] = useState<RewriteScope>("none");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const headingText = title ?? heading;
  const editing = draftState ? draftState.editing : internalEditing;
  const draft = draftState ? draftState.value : internalDraft;
  const setEditing = (next: boolean) => {
    if (draftState) draftState.onEditingChange(next);
    else setInternalEditing(next);
  };
  const setDraft = (next: string) => {
    if (draftState) draftState.onChange(next);
    else setInternalDraft(next);
  };

  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  const enterEdit = () => {
    // Seed with the (possibly cached) draft when present, otherwise with the
    // saved content — switching back to a tab resumes where the user left off.
    setDraft(draft || content);
    setDraftTitle(title ?? "");
    setEditing(true);
    setSelectedScope("none");
  };

  const updateSelection = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const target = event.currentTarget;
    setSelectedScope(classifyRewriteScope(draft, target.selectionStart, target.selectionEnd));
  };

  const streamedContent = streaming
    ? streaming.targetRange
      ? mergeStreamedRegion(
          streaming.baseContent ?? content,
          resolveStreamingRegion((streaming.baseContent ?? content).length, streaming.targetRange),
          streaming.text,
          content,
        ).merged
      : streaming.text || content
    : content;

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
        <StreamingTextView text={streamedContent} />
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
          <>
            {(() => {
              const headingMatches = Array.from(displayContent.matchAll(/^(#{1,3})\s+(.+)$/gm))
                .map((m) => {
                  const levelStr = m[1] ?? "";
                  const textStr = (m[2] ?? "").trim();
                  return {
                    level: levelStr.length,
                    text: textStr,
                    id: textStr.toLowerCase().replace(/\s+/g, "-"),
                  };
                })
                .filter((h) => h.text.length > 0);
              if (headingMatches.length < 2) return null;
              return (
                <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-lg bg-surface/50 p-1.5 text-xs text-zinc-400">
                  <span className="text-zinc-500 font-medium px-1">{t.uiJumpToHeading}:</span>
                  {headingMatches.slice(0, 8).map((h) => (
                    <button
                      key={h.id + h.text}
                      type="button"
                      className="rounded-full px-1.5 py-0.5 hover:bg-surface hover:text-zinc-200 transition-colors truncate max-w-[140px]"
                      onClick={() => {
                        const el = document.getElementById(h.id);
                        el?.scrollIntoView({ behavior: "smooth" });
                      }}
                    >
                      {h.text}
                    </button>
                  ))}
                </div>
              );
            })()}
            <MarkdownView content={displayContent} />
          </>
        ) : (
          <p className="text-sm text-zinc-500">
            {t.empty} - {t.clickToEdit}
          </p>
        )}
        {rewrite?.suggestion && (
          <RewriteSuggestionView suggestion={rewrite.suggestion} rewrite={rewrite} />
        )}
        {generationContext && <GenerationContextPanel {...generationContext} />}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <SelectionToolbar scope={selectedScope} onRequest={(scope) => rewrite?.onRequest?.(scope)} />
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
          onSelect={updateSelection}
          onKeyUp={updateSelection}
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
          onSelect={updateSelection}
          onKeyUp={updateSelection}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
          }}
        />
      )}
      {generationContext && <GenerationContextPanel {...generationContext} />}
    </div>
  );
}

function RewriteSuggestionView({
  suggestion,
  rewrite,
}: {
  suggestion: MarkdownRewriteSuggestion;
  rewrite: NonNullable<ComponentProps<typeof MarkdownEditor>["rewrite"]>;
}) {
  if (suggestion.scope === "word") {
    return suggestion.anchorRect ? (
      <GhostTextOverlay
        anchorRect={suggestion.anchorRect}
        suggestionText={suggestion.after}
        onAccept={() => rewrite.onAccept?.(suggestion.after)}
        onReject={() => rewrite.onReject?.()}
      />
    ) : (
      <InlineDiffSpan
        before={suggestion.before}
        after={suggestion.after}
        onAccept={() => rewrite.onAccept?.(suggestion.after)}
        onReject={() => rewrite.onReject?.()}
      />
    );
  }
  if (suggestion.scope === "sentence") {
    return (
      <InlineDiffSpan
        before={suggestion.before}
        after={suggestion.after}
        onAccept={() => rewrite.onAccept?.(suggestion.after)}
        onReject={() => rewrite.onReject?.()}
      />
    );
  }
  const candidate = suggestion.candidate ?? { id: "rewrite-current", text: suggestion.after };
  return (
    <RewriteIsolationCard
      sourceText={suggestion.before}
      candidate={candidate}
      candidates={suggestion.candidates}
      onAccept={rewrite.onAccept}
      onAcceptEdited={rewrite.onAccept}
      onStoreOnly={rewrite.onStoreOnly}
      onDiscard={rewrite.onDiscard}
    />
  );
}

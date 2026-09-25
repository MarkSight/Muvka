"use client";

/**
 * D-008: pre-commit side-by-side diff between the current prompt field and the
 * review candidate, with per-segment accept/keep-original toggles and the
 * accept-all / keep-all shortcuts. Pure presentation + local checkbox state:
 * the only side effect is the single `onAccept(finalText)` call on confirm.
 *
 * When `status === "generating"` (candidate still streaming) it renders a live
 * preview instead, so "generating…" shows before the first accepted segment.
 */

import { useI18n } from "@/lib/i18n/provider";
import { useEffect, useMemo, useState } from "react";

export interface PromptDiffSegment {
  /** -1 marks the degenerate whole-text group when segment counts differ. */
  index: number;
  beforeText: string;
  afterText: string;
  accepted: boolean;
}

export type PromptDiffStatus = "generating" | "ready";

const SEGMENT_SEPARATOR = /\n{2,}/;
const SEGMENT_JOIN = "\n\n";

function splitSegments(text: string): string[] {
  const parts = text.split(SEGMENT_SEPARATOR);
  return parts[parts.length - 1] === "" ? parts.slice(0, -1) : parts;
}

/** D-008 分支 1/2: split on blank lines; equal counts map index-to-index, otherwise one whole group. */
export function segmentPromptDiff(before: string, after: string): PromptDiffSegment[] {
  const beforeParts = splitSegments(before);
  const afterParts = splitSegments(after);
  if (beforeParts.length !== afterParts.length) {
    return [{ index: -1, beforeText: before, afterText: after, accepted: true }];
  }
  return beforeParts.map((beforeText, index) => ({
    index,
    beforeText,
    afterText: afterParts[index] ?? "",
    accepted: true,
  }));
}

/** D-008 输出: accepted segments take the candidate text, the rest keep the original. */
export function mergePromptDiff(segments: PromptDiffSegment[]): string {
  return segments
    .map((segment) => (segment.accepted ? segment.afterText : segment.beforeText))
    .join(SEGMENT_JOIN);
}

export function PromptDiffReview({
  before,
  after,
  status,
  onAccept,
  onDiscard,
}: {
  before: string;
  after: string;
  status: PromptDiffStatus;
  onAccept: (finalText: string) => void;
  onDiscard: () => void;
}) {
  const { t } = useI18n();
  const segments = useMemo(() => segmentPromptDiff(before, after), [before, after]);
  const [checked, setChecked] = useState<boolean[]>(() => segments.map((s) => s.accepted));

  // A new candidate (different before/after) resets local check state.
  useEffect(() => {
    setChecked(segments.map((s) => s.accepted));
  }, [segments]);

  if (status === "generating") {
    return (
      <div className="rounded-xl border border-line bg-panel p-3">
        <div className="flex items-center gap-2 text-xs text-zinc-400">
          <span className="h-3 w-3 animate-spin rounded-full border border-zinc-600 border-t-zinc-300" />
          <span>{t.genBarEnhanceLabel}…</span>
        </div>
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs text-zinc-300">
          {after}
        </pre>
      </div>
    );
  }

  const first = segments[0];
  const degenerate = segments.length === 1 && !!first && first.index === -1;
  const effective = segments.map((s, i) => ({ ...s, accepted: checked[i] ?? s.accepted }));
  const finalText = mergePromptDiff(effective);

  return (
    <div className="rounded-xl border border-line bg-panel p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-xs uppercase tracking-wide text-zinc-500">{t.genBarEnhanceLabel}</p>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="chip bg-accent/20 text-accent hover:bg-accent/30"
            onClick={() => {
              setChecked(segments.map(() => true));
              onAccept(mergePromptDiff(segments.map((s) => ({ ...s, accepted: true }))));
            }}
          >
            {t.reviewAcceptAll}
          </button>
          <button
            type="button"
            className="chip bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
            onClick={onDiscard}
          >
            {t.reviewKeepAll}
          </button>
        </div>
      </div>

      <div className="space-y-2">
        {segments.map((segment, i) => (
          <SegmentRow
            key={segment.index}
            label={degenerate ? t.reviewNewGroup : `${t.reviewPerSegment} ${segment.index + 1}`}
            checked={checked[i] ?? segment.accepted}
            onToggle={() => setChecked((prev) => prev.map((v, idx) => (idx === i ? !v : v)))}
            text={segment.afterText}
            keepLabel={t.reviewKeepOriginal}
            keepChecked={!(checked[i] ?? segment.accepted)}
            onKeep={() => setChecked((prev) => prev.map((v, idx) => (idx === i ? false : v)))}
          />
        ))}
      </div>

      <button
        type="button"
        className="mt-3 w-full rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
        onClick={() => onAccept(finalText)}
      >
        {t.reviewAccept}
      </button>
    </div>
  );
}

function SegmentRow({
  label,
  checked,
  onToggle,
  text,
  keepChecked,
  keepLabel,
  onKeep,
}: {
  label: string;
  checked: boolean;
  onToggle: () => void;
  text: string;
  keepChecked: boolean;
  keepLabel: string;
  onKeep: () => void;
}) {
  return (
    <div className="rounded-lg border border-line bg-black/20 p-2">
      <div className="mb-1 flex items-center gap-3">
        <button
          type="button"
          className={`text-xs ${checked ? "text-accent" : "text-zinc-500"}`}
          onClick={onToggle}
        >
          <span className="mr-1">{checked ? "☑" : "☐"}</span>
          {label}
        </button>
        <button
          type="button"
          className={`text-xs ${keepChecked ? "text-zinc-300" : "text-zinc-500"}`}
          onClick={onKeep}
        >
          {keepLabel}
        </button>
      </div>
      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs text-zinc-300">{text}</pre>
    </div>
  );
}

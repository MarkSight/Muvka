import { useI18n } from "@/lib/i18n/provider";
import React, { useEffect, useMemo, useState } from "react";
import type { RewriteCandidate } from "./rewriteWritebackState";

export interface RewriteDiffToken {
  value: string;
  changed: boolean;
}

export interface RewriteIsolationLabels {
  accept?: string;
  storeOnly?: string;
  discard?: string;
  edit?: string;
  finishEdit?: string;
  history?: string;
  historyLabel?: string;
}

export interface RewriteIsolationCardProps {
  sourceText: string;
  candidate: RewriteCandidate;
  candidates?: RewriteCandidate[];
  onAccept?: (text: string) => void;
  onAcceptEdited?: (text: string) => void;
  onStoreOnly?: (text: string) => void;
  onDiscard?: () => void;
  onEdit?: (text: string) => void;
  onSelectCandidate?: (candidate: RewriteCandidate) => void;
  labels?: RewriteIsolationLabels;
}

function tokenizeRewriteText(text: string): string[] {
  return text.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
}

export function buildRewriteDiff(sourceText: string, candidateText: string): RewriteDiffToken[] {
  const sourceTokens = tokenizeRewriteText(sourceText);
  const candidateTokens = tokenizeRewriteText(candidateText);
  const table = Array.from({ length: sourceTokens.length + 1 }, () =>
    Array<number>(candidateTokens.length + 1).fill(0),
  );
  const readCell = (row: number, column: number): number => table[row]?.[column] ?? 0;

  for (let sourceIndex = sourceTokens.length - 1; sourceIndex >= 0; sourceIndex -= 1) {
    for (
      let candidateIndex = candidateTokens.length - 1;
      candidateIndex >= 0;
      candidateIndex -= 1
    ) {
      const row = table[sourceIndex];
      if (!row) continue;
      row[candidateIndex] =
        sourceTokens[sourceIndex] === candidateTokens[candidateIndex]
          ? readCell(sourceIndex + 1, candidateIndex + 1) + 1
          : Math.max(
              readCell(sourceIndex + 1, candidateIndex),
              readCell(sourceIndex, candidateIndex + 1),
            );
    }
  }

  const matchedCandidateIndexes = new Set<number>();
  let sourceIndex = 0;
  let candidateIndex = 0;
  while (sourceIndex < sourceTokens.length && candidateIndex < candidateTokens.length) {
    if (sourceTokens[sourceIndex] === candidateTokens[candidateIndex]) {
      matchedCandidateIndexes.add(candidateIndex);
      sourceIndex += 1;
      candidateIndex += 1;
    } else if (
      readCell(sourceIndex + 1, candidateIndex) >= readCell(sourceIndex, candidateIndex + 1)
    ) {
      sourceIndex += 1;
    } else {
      candidateIndex += 1;
    }
  }

  return candidateTokens.map((value, index) => ({
    value,
    changed: !/^\s+$/.test(value) && !matchedCandidateIndexes.has(index),
  }));
}

export function RewriteIsolationCard({
  sourceText,
  candidate,
  candidates = [],
  onAccept,
  onAcceptEdited,
  onStoreOnly,
  onDiscard,
  onEdit,
  onSelectCandidate,
  labels,
}: RewriteIsolationCardProps) {
  const { t } = useI18n();
  const [selectedCandidateId, setSelectedCandidateId] = useState(candidate.id);
  const [editing, setEditing] = useState(false);
  const [editedText, setEditedText] = useState(candidate.text);
  const [historyOpen, setHistoryOpen] = useState(false);

  const selectedCandidate =
    candidates.find((entry) => entry.id === selectedCandidateId) ?? candidate;
  useEffect(() => {
    setSelectedCandidateId(candidate.id);
    setEditedText(candidate.text);
    setEditing(false);
  }, [candidate.id, candidate.text]);

  const displayedText = editing ? editedText : selectedCandidate.text;
  const diff = useMemo(
    () => buildRewriteDiff(sourceText, displayedText),
    [displayedText, sourceText],
  );
  const acceptLabel = labels?.accept ?? t.rewriteAccept;
  const storeOnlyLabel = labels?.storeOnly ?? t.rewriteStoreOnly;
  const discardLabel = labels?.discard ?? t.rewriteDiscard;
  const editLabel = editing ? (labels?.finishEdit ?? t.save) : (labels?.edit ?? t.edit);
  const historyLabel = labels?.history ?? t.rewriteHistory;

  function handleEdit(nextText: string) {
    setEditedText(nextText);
    onEdit?.(nextText);
  }

  function handleAccept() {
    // 编辑后接受：the edited text is the accepted payload, not the original candidate.
    const accept = onAcceptEdited ?? onAccept;
    accept?.(displayedText);
  }

  function selectCandidate(nextCandidate: RewriteCandidate) {
    setSelectedCandidateId(nextCandidate.id);
    setEditedText(nextCandidate.text);
    setEditing(false);
    onSelectCandidate?.(nextCandidate);
  }

  return (
    <section
      className="rounded-xl border border-line bg-panel p-3"
      aria-label={t.rewriteScopeParagraph}
    >
      <div className="whitespace-pre-wrap" aria-live="polite">
        {diff.map((token, index) =>
          token.changed ? (
            <mark
              key={`${token.value}-${index}`}
              className="rounded-mark bg-status-warning-soft text-status-warning-fg"
            >
              {token.value}
            </mark>
          ) : (
            <React.Fragment key={`${token.value}-${index}`}>{token.value}</React.Fragment>
          ),
        )}
      </div>
      {editing && (
        <textarea
          className="mt-2 min-h-24 w-full rounded-lg border border-line bg-transparent p-2"
          aria-label={t.edit}
          value={editedText}
          onChange={(event) => handleEdit(event.target.value)}
        />
      )}
      <div className="mt-2 flex flex-wrap gap-1">
        <button
          type="button"
          className="btn-ghost text-xs"
          onClick={() => setEditing((value) => !value)}
        >
          {editLabel}
        </button>
        <button type="button" className="btn text-xs" onClick={handleAccept}>
          {acceptLabel}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          onClick={() => onStoreOnly?.(displayedText)}
        >
          {storeOnlyLabel}
        </button>
        <button type="button" className="btn-ghost text-xs" onClick={() => onDiscard?.()}>
          {discardLabel}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          aria-expanded={historyOpen}
          aria-controls="rewrite-candidate-history"
          onClick={() => setHistoryOpen((value) => !value)}
        >
          {historyLabel}
        </button>
      </div>
      {historyOpen && (
        <div
          id="rewrite-candidate-history"
          className="mt-2 space-y-1"
          aria-label={labels?.historyLabel ?? t.rewriteHistory}
        >
          {candidates.map((historyCandidate) => (
            <button
              key={historyCandidate.id}
              type="button"
              className="block w-full truncate rounded-full px-2 py-1 text-left text-xs hover:bg-accent/10"
              aria-current={historyCandidate.id === selectedCandidate.id ? "true" : undefined}
              onClick={() => selectCandidate(historyCandidate)}
            >
              {historyCandidate.text}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

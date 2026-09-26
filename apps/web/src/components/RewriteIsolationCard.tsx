/**
 * 段落级改写的隔离卡：词级 diff 高亮改动，可改文本、接受、只存档、放弃，并翻候选历史。
 *
 * UI owner：段落改写的对比与操作区；候选的存取与写回状态归 `rewriteWritebackState.ts`，
 * 本组件只在用户点击时把文本交给调用方（`MarkdownEditor` 转给 `rewrite.*` 回调）。
 * 数据通道：`sourceText` 与 `candidate`/`candidates` 由调用方传入，本组件不发请求、不改调用方的数据。
 * 渲染状态：查看态与编辑态（编辑时 diff 跟着编辑内容实时重算）、候选历史展开/收起。
 * 响应式：`flex-wrap` 的操作行，窄屏自动换行，无断点分支；无动画。
 */
import { useI18n } from "@/lib/i18n/provider";
import React, { useEffect, useMemo, useState } from "react";
import type { RewriteCandidate } from "./rewriteWritebackState";

/** diff 里的一个词元。`changed` 为真的词元用 `<mark>` 标出。 */
export interface RewriteDiffToken {
  value: string;
  changed: boolean;
}

/** 操作按钮文案覆盖项；缺省时用 i18n 的 `t.rewrite*`。传入是为了让调用方复用同一张卡换措辞。 */
export interface RewriteIsolationLabels {
  accept?: string;
  storeOnly?: string;
  discard?: string;
  edit?: string;
  finishEdit?: string;
  history?: string;
  historyLabel?: string;
}

/**
 * 卡片入参。
 *
 * `candidate` 是当前候选（也是历史里的一项），`candidates` 是可选的历史列表（含当前）。
 * 所有回调都可省略：省略时对应按钮仍在，但点击没有副作用——调用方按需接哪些动作。
 */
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

/**
 * 切词：连续的空白、连续的字母/数字/下划线、单个其他字符各算一个词元。
 *
 * 空白单独成元，才能让 diff 在标点与空格处对齐，而不是把整句当成一个词元。
 */
function tokenizeRewriteText(text: string): string[] {
  return text.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
}

/**
 * 用最长公共子序列算出候选相对原文的改动词元。
 *
 * 返回的是候选侧的词元序列，`changed` 表示该词元不在公共子序列里；纯空白词元永不算改动，
 * 否则换行或缩进变化会整片标红。复杂度 O(原文词数 × 候选词数)，用于段落级文本。
 * 两边词元数量很多时这张表会明显变大，本卡只处理段落，不处理整篇文档。
 */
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

/**
 * 渲染改写隔离卡。
 *
 * 选中的候选是本组件的局部状态，初始为 `candidate`；换了一条候选（`candidate.id` 或文本变了）
 * 就重置选中项、编辑内容与编辑态，避免把上一条的编辑结果提交到新候选上。
 * 「接受」走 `onAcceptEdited` 优先、回退 `onAccept`；「只存档」「放弃」用当前显示文本/当前选中项。
 */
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

  // 选中的候选找不到（历史被换掉）时退回传入的当前候选，卡片不会空着。
  const selectedCandidate =
    candidates.find((entry) => entry.id === selectedCandidateId) ?? candidate;
  // 换候选就丢弃上一条的编辑内容与编辑态。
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

  /** 编辑框每次输入都上报调用方（受控），内容同时留在本地供 diff 实时重算。 */
  function handleEdit(nextText: string) {
    setEditedText(nextText);
    onEdit?.(nextText);
  }

  /** 接受当前显示文本：编辑过的内容优先，调用方只给了 `onAccept` 时退回它。 */
  function handleAccept() {
    const accept = onAcceptEdited ?? onAccept;
    accept?.(displayedText);
  }

  /** 切到历史里的另一条候选，同时退出编辑态，避免编辑内容被带到新候选。 */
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

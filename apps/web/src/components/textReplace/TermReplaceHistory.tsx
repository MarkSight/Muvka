"use client";

/**
 * 术语替换历史：最近的批次列表、撤销（带确认）与撤销冲突清单。
 *
 * 数据通道：挂载时 `GET /text-replacements` → 批次列表；撤销 → `POST /text-replacements/[batchId]/undo`
 * （`confirmDestructive: true`）→ 成功后重取列表。批次只含摘要，不含被替换字段的原文。
 * 边界：撤销是否可行由服务端裁决（字段之后被改过、对象已删除都会 409 `replace_undo_conflict`，
 * 一行不写）；本组件只把冲突对象列出来并给跳转链接，不做部分撤销。
 * 状态集合：加载中、失败（可重试）、空、列表；撤销中禁用该行按钮；撤销结果区显示成功提示或冲突清单。
 * 响应式：行内信息自动换行。键盘：撤销按钮与冲突链接都可 Tab 到达。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { requestJson } from "@/lib/api";
import { diagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { TextReplacementSummary } from "@/lib/server/dataObjects/projectTextReplace";
import { objectPagePath } from "@/lib/termReplaceSelection";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

interface UndoConflict {
  objectKind: string;
  objectId: string;
  objectLabel: string;
  reason: "target_modified" | "target_missing";
}

type UndoOutcome =
  | { kind: "success"; objects: number }
  | { kind: "conflict"; conflicts: UndoConflict[] }
  | { kind: "error"; code: string };

export function TermReplaceHistory({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const base = `/api/projects/${encodeURIComponent(projectId)}/text-replacements`;
  const [batches, setBatches] = useState<TextReplacementSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<UndoOutcome | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    const result = await requestJson<{ batches: TextReplacementSummary[] }>(base);
    if (result.ok) setBatches(result.data.batches);
    else setFailed(true);
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  async function undo(batch: TextReplacementSummary) {
    const accepted = await confirm({
      title: t.termReplaceUndo,
      message: interpolateMessage(t.termReplaceUndoConfirmBody, { objects: batch.objects }),
      confirmLabel: t.termReplaceUndo,
    });
    if (!accepted) return;
    setUndoing(batch.batchId);
    setOutcome(null);
    const result = await requestJson<
      { restored: { objects: number } },
      { error?: string; details?: { conflicts?: UndoConflict[] } }
    >(`${base}/${encodeURIComponent(batch.batchId)}/undo`, {
      json: { confirmDestructive: true },
    });
    setUndoing(null);
    if (result.ok) {
      setOutcome({ kind: "success", objects: result.data.restored.objects });
      await load();
      return;
    }
    const body = result.failure.body;
    if (body?.error === "replace_undo_conflict" && body.details?.conflicts) {
      setOutcome({ kind: "conflict", conflicts: body.details.conflicts });
    } else {
      setOutcome({ kind: "error", code: body?.error ?? "unknown" });
    }
  }

  return (
    <div className="space-y-3">
      {outcome?.kind === "success" ? (
        <output className="block text-13 text-status-success-fg">
          {interpolateMessage(t.termReplaceUndoSuccess, { objects: outcome.objects })}
        </output>
      ) : null}
      {outcome?.kind === "error" ? (
        <p role="alert" className="text-13 text-status-danger-fg">
          {diagnosticCodeText(outcome.code, t)}
        </p>
      ) : null}
      {outcome?.kind === "conflict" ? (
        <div role="alert" className="space-y-1">
          <p className="text-13 text-status-danger-fg">{t.termReplaceUndoConflictTitle}</p>
          <ul aria-label={t.termReplaceUndoConflictTitle} className="space-y-1">
            {outcome.conflicts.map((conflict) => (
              <li
                key={`${conflict.objectKind}:${conflict.objectId}`}
                className="flex flex-wrap items-center gap-2 text-13"
              >
                <Link
                  href={`/p/${encodeURIComponent(projectId)}/${objectPagePath(conflict.objectKind)}`}
                  className="text-fg-heading underline"
                >
                  {conflict.objectLabel}
                </Link>
                <span className="text-fg-subtle">
                  {(t as Record<string, string>)[`termReplaceUndoConflict_${conflict.reason}`] ??
                    ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {failed ? (
        <p role="alert" className="text-13 text-status-warning-fg">
          {t.operationFailed}{" "}
          <button type="button" className="underline" onClick={() => void load()}>
            {t.retry}
          </button>
        </p>
      ) : batches === null ? (
        <p className="text-13 text-fg-subtle">{t.loading}</p>
      ) : batches.length === 0 ? (
        <p className="text-13 text-fg-subtle">{t.termReplaceHistoryEmpty}</p>
      ) : (
        <ul className="space-y-2">
          {batches.map((batch) => (
            <li
              key={batch.batchId}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line p-2"
            >
              <span className="min-w-0 flex-1 break-words text-13 text-fg-heading">
                <span>{batch.find}</span>
                {" → "}
                <span>{batch.replace}</span>
              </span>
              <span className="text-12 text-fg-subtle">
                {interpolateMessage(t.termReplaceHistoryCounts, {
                  objects: batch.objects,
                  matches: batch.matches,
                })}
              </span>
              <time
                className="text-12 text-fg-subtle"
                dateTime={new Date(batch.appliedAt).toISOString()}
              >
                {new Date(batch.appliedAt).toLocaleString()}
              </time>
              {batch.status === "undone" ? (
                <span className="chip bg-chip text-fg-muted">{t.termReplaceUndone}</span>
              ) : (
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  disabled={undoing !== null}
                  onClick={() => void undo(batch)}
                >
                  {t.termReplaceUndo}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {dialog}
    </div>
  );
}

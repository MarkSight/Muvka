"use client";

import { api } from "@/lib/api";
import { type BatchCostQuote, getBatchCostQuote } from "@/lib/client/costQuoteBridge";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskDurationEstimate } from "@/lib/server/taskDurationEstimate";
import type { TaskType } from "@markartland/shared";
import { useEffect, useMemo, useState } from "react";

export interface BatchConfirmLabels {
  count: string;
  cost: string;
  estimatedWait: string;
  quoted: string;
  quotedPartial: string;
  unavailable: string;
  error: string;
  projectWait: string;
  globalWait: string;
  insufficientData: string;
}

const englishLabels: BatchConfirmLabels = {
  count: "Tasks",
  cost: "Cost",
  estimatedWait: "Estimated wait",
  quoted: "Estimated cost: {amount} {currency}",
  quotedPartial: "Partial cost estimate: {amount} {currency}",
  unavailable: "Cost unavailable",
  error: "Cost estimate failed",
  projectWait: "Estimated wait: {min}–{max}",
  globalWait: "Estimated wait across projects: {min}–{max}",
  insufficientData: "Not enough data to estimate wait time",
};

function interpolate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

function formatMilliseconds(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes}m`;
}

export function formatBatchConfirmMessage(
  input: {
    count: number;
    costQuote: BatchCostQuote;
    duration: TaskDurationEstimate;
  },
  labels: BatchConfirmLabels = englishLabels,
): string {
  const cost =
    input.costQuote.state === "quoted"
      ? interpolate(labels.quoted, {
          amount: input.costQuote.totalUsd.toFixed(2),
          currency: input.costQuote.currency,
        })
      : input.costQuote.state === "quoted_partial"
        ? `${interpolate(labels.quotedPartial, {
            amount: input.costQuote.knownTotalUsd.toFixed(2),
            currency: input.costQuote.currency,
          })} (${input.costQuote.unknownCount} unknown)`
        : input.costQuote.state === "error"
          ? labels.error
          : labels.unavailable;

  const wait =
    input.duration.source === "insufficient_data"
      ? labels.insufficientData
      : interpolate(input.duration.source === "project" ? labels.projectWait : labels.globalWait, {
          min: formatMilliseconds(input.duration.p50Ms),
          max: formatMilliseconds(input.duration.p90Ms),
        });

  const waitLine =
    input.duration.source === "insufficient_data" ? `${labels.estimatedWait}: ${wait}` : wait;

  return [`${labels.count}: ${input.count}`, `${labels.cost}: ${cost}`, waitLine].join("\n");
}

export function useBatchActionSummary(
  projectId: string,
  /** Single-type batches get a cost/duration quote for that type. `null` means
   * the selection mixes task types (or is unknown) — a type-specific quote
   * would misdescribe the batch, so only the count is reported. */
  taskType: TaskType | null,
  count: number,
) {
  const { t } = useI18n();
  const [costQuote, setCostQuote] = useState<BatchCostQuote>({ state: "unavailable" });
  const [duration, setDuration] = useState<TaskDurationEstimate>({ source: "insufficient_data" });
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (taskType === null) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void Promise.all([
      getBatchCostQuote({ projectId, taskType, count }).catch(
        () => ({ state: "error", message: "quote_failed" }) as const,
      ),
      api<{ estimate: TaskDurationEstimate }>(
        `/api/projects/${projectId}/tasks/duration-estimate?type=${encodeURIComponent(taskType)}`,
      )
        .then((response) => response.estimate)
        .catch(() => ({ source: "insufficient_data" }) as const),
    ]).then(([nextCost, nextDuration]) => {
      if (cancelled) return;
      setCostQuote(nextCost);
      setDuration(nextDuration);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [count, projectId, taskType]);

  const message = useMemo(() => {
    const labels: BatchConfirmLabels = {
      count: t.batchConfirmCount,
      cost: t.batchConfirmCost,
      estimatedWait: t.batchConfirmEstimatedWait,
      quoted: t.batchCostQuoted,
      quotedPartial: t.batchCostQuotedPartial,
      unavailable: t.batchCostUnavailable,
      error: t.batchCostError,
      projectWait: t.batchWaitProject,
      globalWait: t.batchWaitGlobal,
      insufficientData: t.batchWaitInsufficientData,
    };
    if (taskType === null) return `${labels.count}: ${count}`;
    return formatBatchConfirmMessage({ count, costQuote, duration }, labels);
  }, [costQuote, count, duration, t, taskType]);

  return { costQuote, duration, loading, message };
}

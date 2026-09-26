"use client";

/**
 * 批量动作的确认文案：把任务数、成本报价与等待时长估计拼成一段确认消息。
 *
 * 数据通道：`getBatchCostQuote`（客户端成本 helper）与
 * `GET /api/projects/:projectId/tasks/duration-estimate` 并行取数，任一失败只降级自己那一行。
 * 单位：`TaskDurationEstimate` 的 `p50Ms` / `p90Ms` 是毫秒，展示时换算成 s / m。
 * 边界：只拼文案，不弹确认、不提交批量动作；确认由调用方（队列面板）拿到消息后再发。
 * 不变量：被 `apps/web/src/components/queue/BatchActionSummary.test.ts` 按源码文本扫描：混合类型守卫的
 * 三处（参数类型 `taskType: TaskType | null`、`if (taskType === null)` 分支、只报数量的返回）必须原样
 * 保留。
 */

import { api } from "@/lib/api";
import { type BatchCostQuote, getBatchCostQuote } from "@/lib/client/costQuoteBridge";
import { useI18n } from "@/lib/i18n/provider";
import type { TaskDurationEstimate } from "@/lib/server/taskDurationEstimate";
import type { TaskType } from "@markartland/shared";
import { useEffect, useMemo, useState } from "react";

/** 确认消息用到的全部文案；由调用方传入本地化版本。 */
export interface BatchConfirmLabels {
  count: string;
  cost: string;
  estimatedWait: string;
  /** 完整报价模板，含 `{amount}` 与 `{currency}` 占位符。 */
  quoted: string;
  /** 部分报价模板，同样含两个占位符；未知条数另外拼接。 */
  quotedPartial: string;
  unavailable: string;
  error: string;
  /** 项目内估计模板，含 `{min}` 与 `{max}` 占位符。 */
  projectWait: string;
  /** 跨项目估计模板，占位符同上。 */
  globalWait: string;
  insufficientData: string;
}

/** 缺省文案：只在调用方没传 labels 时使用（测试直接调 `formatBatchConfirmMessage` 走的就是这条路径）。 */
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

/** 把 `{key}` 占位符换成值；缺值时保留原占位符，方便发现漏传。 */
function interpolate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

/**
 * 毫秒换算成展示用的 s / m：秒四舍五入且下限 1 秒（避免出现 0s），满 60 秒改显示分钟并四舍五入。
 *
 * 取整到整分钟，所以 60 秒显示 1m 而不是零分钟后缀。
 */
function formatMilliseconds(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes}m`;
}

/**
 * 拼确认消息：任务数、成本行、等待行三段，换行分隔。
 *
 * 成本四态各有措辞：`quoted` 报总额、`quoted_partial` 额外标出未知条数（不藏未知）、`error` 与
 * `unavailable` 分别说失败与不可用。等待行按 `source` 区分项目内与跨项目估计，样本不足时直接说数据不足，
 * 不拿 0 顶替。
 */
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

/**
 * 为一个批量选择取成本报价与等待估计，并给出确认消息。
 *
 * 两个请求并行，各自失败各自降级（成本失败显示失败文案，时长失败显示数据不足），不互相阻塞；依赖变化时
 * 用 `cancelled` 标记丢弃过期响应。`taskType` 为 null 时只报数量。
 */
export function useBatchActionSummary(
  projectId: string,
  /** 单一类型的选择才做成本 / 时长报价。`null` 表示选择混了多种任务类型（或类型未知）——按某一类型报价
   * 会误述整批，所以只报数量。 */
  taskType: TaskType | null,
  count: number,
) {
  const { t } = useI18n();
  const [costQuote, setCostQuote] = useState<BatchCostQuote>({ state: "unavailable" });
  const [duration, setDuration] = useState<TaskDurationEstimate>({ source: "insufficient_data" });
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    // 混合类型只报数量：不取报价，也不留 loading
    if (taskType === null) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    // 两个请求各自兜底：任一失败只降级自己那一行，不让整块 await 一起失败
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
      // 依赖变了就丢弃过期响应，避免旧报价盖住新选择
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

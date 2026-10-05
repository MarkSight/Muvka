"use client";

/**
 * 任务与记录时间字段的展示件：时间格式化、任务的三段时间、失败详情、模型名脱敏。
 *
 * UI owner：任务页与 Agent 页的时间/失败信息呈现；时间字段由各读模型给出，本文件只负责格式化。
 * 数据通道：props 传入，不取数、不缓存。
 * 响应式：`flex-wrap` 一行排不下就换行，无断点分支；无动画。
 */
import type { Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";

/**
 * 把 epoch 毫秒格式化成 yyyy/MM/dd HH:mm:ss（24 小时制，按传入 locale 排列）。
 *
 * `null`、`undefined`、非数字、`NaN` 以及超出 `Date` 可表示范围的值都返回 `missing`，
 * 不抛异常也不显示 Invalid Date。
 */
export function formatRecordTime(
  value: number | null | undefined,
  locale: Locale,
  missing: string,
): string {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    Number.isNaN(new Date(value).getTime())
  )
    return missing;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(value);
}
/**
 * 任务的三段时间：创建、开始、结束。
 *
 * 三个字段都是 epoch 毫秒；`startTime`/`endTime` 为 null 表示任务还没开始/还没结束（不是 0 时刻），
 * 一律显示 `t.uiNotRecorded`。
 */
export function TaskMetadata({
  task,
}: { task: { createdAt: number; startTime: number | null; endTime: number | null } }) {
  const { t, locale } = useI18n();
  return (
    <dl className="text-12 text-fg-subtle">
      <div className="flex flex-wrap gap-x-4">
        <dt className="inline">
          {t.uiCreatedAt}{" "}
          <dd className="inline">{formatRecordTime(task.createdAt, locale, t.uiNotRecorded)}</dd>
        </dt>
        <dt className="inline">
          {t.taskStart}{" "}
          <dd className="inline">{formatRecordTime(task.startTime, locale, t.uiNotRecorded)}</dd>
        </dt>
        <dt className="inline">
          {t.uiEndedAt}{" "}
          <dd className="inline">{formatRecordTime(task.endTime, locale, t.uiNotRecorded)}</dd>
        </dt>
      </div>
    </dl>
  );
}

/** 失败原因默认折叠：长堆栈不占列表高度，展开后限高滚动且 `break-all` 防止长 token 撑破行宽。 */
export function TaskFailureDetails({ reason }: { reason: string }) {
  const { t } = useI18n();
  return (
    <details className="mt-1 text-12">
      <summary className="cursor-pointer text-status-danger-fg">{t.uiTaskFailure}</summary>
      <p className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-fg-muted">
        {reason}
      </p>
    </details>
  );
}

/**
 * 列表里显示用的模型名：去掉解析层的 `openai-compatible::` 前缀，只留模型 id。
 *
 * `null`/空串返回破折号占位（任务没有模型，或该类型任务不使用模型）。
 */
export function formatTaskModel(model: string | null): string {
  if (!model) return "—";
  return model.replace(/^openai-compatible::/, "");
}

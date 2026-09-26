"use client";

import type { Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";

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
export function TaskMetadata({
  task,
}: { task: { createdAt: number; startTime: number | null; endTime: number | null } }) {
  const { t, locale } = useI18n();
  return (
    <dl className="text-xs text-zinc-500">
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

export function TaskFailureDetails({ reason }: { reason: string }) {
  const { t } = useI18n();
  return (
    <details className="mt-1 text-xs">
      <summary className="cursor-pointer text-status-danger-fg">{t.uiTaskFailure}</summary>
      <p className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-zinc-400">
        {reason}
      </p>
    </details>
  );
}

export function formatTaskModel(model: string | null): string {
  if (!model) return "—";
  return model.replace(/^openai-compatible::/, "");
}

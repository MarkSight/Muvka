"use client";

import { api } from "@/lib/api";
import { diagnosticReasonDetailsText, diagnosticReasonText } from "@/lib/client/diagnosticCodeText";
import { DICTIONARIES, type Dict, type Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useRef, useState } from "react";
import { StateChip } from "./StateChip";
import { useModalDialog } from "./useModalDialog";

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
  // `<dd>` 必须与 `<dt>` 同级成对，包在 div 里分组是描述列表允许的写法
  const fields: Array<[string, number | null]> = [
    [t.uiCreatedAt, task.createdAt],
    [t.taskStart, task.startTime],
    [t.uiEndedAt, task.endTime],
  ];
  return (
    <dl className="flex flex-wrap gap-x-4 text-12 text-fg-subtle">
      {fields.map(([label, value]) => (
        <div key={label}>
          <dt className="inline">{label} </dt>
          <dd className="inline">{formatRecordTime(value, locale, t.uiNotRecorded)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 摘要里首句的最大长度；超过就截断加省略号，避免没有句号的长堆栈撑满一行。 */
const FAILURE_SUMMARY_MAX = 160;

/**
 * 失败原因的首句，用作折叠摘要。
 *
 * 句末只认「。！？」「. ! ?」后跟空白或结尾，以及换行，所以 `gpt-4.1` 这类带点的 token 不会被切开；
 * 首句仍超过上限就截断加省略号。空白原因返回空串，由调用方决定用不用通用文案兜底。
 */
export function failureFirstSentence(reason: string): string {
  const text = reason.trim();
  if (!text) return "";
  const end = text.search(/[。！？]|[.!?](?=\s|$)|\n/);
  const sentence = (end === -1 ? text : text.slice(0, text[end] === "\n" ? end : end + 1)).trim();
  return sentence.length > FAILURE_SUMMARY_MAX
    ? `${sentence.slice(0, FAILURE_SUMMARY_MAX)}…`
    : sentence;
}

/**
 * 失败原因默认折叠：摘要显示白话，未知机器码或空白原因兜底；展开后保留具体补充信息，
 * 限高滚动且 `break-all` 防止长 token 撑破行宽。
 *
 * 摘要的白话也传全文当 `detail`：词条里的数字（如容量拒绝的窗口与报告输入）只在全文里，
 * 只看首句会留下没替换掉的占位符；替换后再按摘要长度截断。
 */
export function TaskFailureDetails({ reason }: { reason: string }) {
  const { t, locale } = useI18n();
  const body = diagnosticReasonDetailsText(reason, t, { locale });
  const summary = diagnosticReasonText(failureFirstSentence(reason), t, { locale, detail: reason });
  return (
    <details className="mt-1 text-12">
      <summary className="cursor-pointer text-status-danger-fg">
        {clampFailureSummary(summary) || t.uiTaskFailure}
      </summary>
      <p className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-fg-muted">
        {body}
      </p>
    </details>
  );
}

/** 摘要行的长度上限：换过白话的句子同样要截断，否则长词条会把摘要撑成一段正文。 */
function clampFailureSummary(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= FAILURE_SUMMARY_MAX) return trimmed;
  return `${trimmed.slice(0, FAILURE_SUMMARY_MAX)}…`;
}

/** ComfyUI 工作流引用末尾的内部注册 id（`:cwf_<hex>`），用户无需看到。 */
const COMFY_WORKFLOW_ID_SUFFIX = /:?cwf_[0-9a-z]+$/i;

/**
 * 列表里显示用的模型名：去掉解析层的 `openai-compatible::` 前缀，只留模型 id；
 * ComfyUI 引用（`comfyui::<工作流名>:cwf_<id>`）去掉内部 `cwf_` id，取不到工作流名时显示 `t` 里的
 * 「ComfyUI 工作流」（调用方没传 `t` 时退回英文，字典只是常量，不依赖 React 上下文）。
 *
 * `null`/空串返回破折号占位（任务没有模型，或该类型任务不使用模型）。
 */
export function formatTaskModel(model: string | null, t?: Dict): string {
  if (!model) return "—";
  const stripped = model.replace(/^openai-compatible::/, "");
  if (!COMFY_WORKFLOW_ID_SUFFIX.test(stripped)) return stripped;
  const name = stripped.replace(COMFY_WORKFLOW_ID_SUFFIX, "").replace(/^comfyui:{1,2}/, "");
  return name || (t ?? DICTIONARIES.en).taskModelComfyWorkflow;
}

/** 创作文档任务 `payload.target` 里认得的步骤；对应字典 `tasksStep_<target>`。 */
const DOCUMENT_STEP_TARGETS: ReadonlySet<string> = new Set([
  "skeleton",
  "strategy",
  "clip_plan",
  "episode_script",
  "shooting_plan",
  "audio_visual_plan",
  "derived_assets",
  "storyboard_table",
]);

/**
 * 创作文档任务的具体步骤名（如「分镜表」），给任务页类型列用；非创作文档任务或认不出的 target 返回 null。
 *
 * 任务类型对所有创作文档都是同一个「创意文档生成」，只看类型列分不出是哪一步。
 */
export function taskStepLabel(
  t: Dict,
  task: { type: string; payload?: Record<string, unknown> | null },
): string | null {
  if (task.type !== "creative_document_generation") return null;
  const target = task.payload?.target;
  if (typeof target !== "string" || !DOCUMENT_STEP_TARGETS.has(target)) return null;
  return (t as Record<string, string>)[`tasksStep_${target}`] ?? null;
}

/** 任务关联的最新视频候选远端恢复进度视图（D-1116）。 */
export interface TaskRemoteRecoveryInfo {
  candidateId: string;
  trackId: string;
  recoveryState: string;
  state: string;
  errorCode: string | null;
}

/**
 * 任务中心「远端结果」小节（D-1116）：
 * - 检查中：running chip；
 * - 已取回：成功状态；
 * - 查询中断：neutral chip + 重查与放弃按钮，放弃走确认弹窗；
 * - 已放弃或供应商失败：danger 文案按诊断码白话说明，不提供重查。
 */
export function TaskRemoteRecoverySection({
  projectId,
  remoteRecovery,
  onAction,
}: {
  projectId: string;
  remoteRecovery: TaskRemoteRecoveryInfo | null | undefined;
  onAction?: (action: "recheck" | "abandon") => void | Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState(false);
  const [confirmAbandon, setConfirmAbandon] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmModalRef = useModalDialog(confirmAbandon, () => setConfirmAbandon(false), cancelRef);

  if (!remoteRecovery) return null;

  const { recoveryState, state, errorCode } = remoteRecovery;
  const isRecovered = recoveryState === "recovered" || state === "succeeded";
  const isInterrupted = recoveryState === "interrupted";
  const isTerminatedFailure =
    recoveryState === "abandoned" ||
    recoveryState === "ignored" ||
    state === "failed" ||
    state === "expired";

  const handleAction = async (action: "recheck" | "abandon") => {
    if (busy) return;
    setBusy(true);
    try {
      if (onAction) {
        await onAction(action);
      } else {
        await api(
          `/api/projects/${projectId}/tracks/${remoteRecovery.trackId}/candidates/${remoteRecovery.candidateId}/recovery`,
          {
            method: "POST",
            json: { action },
          },
        );
      }
    } finally {
      setBusy(false);
      setConfirmAbandon(false);
    }
  };

  return (
    <section className="mt-2 space-y-1 text-12">
      <div className="font-medium text-fg-muted">{t.taskRemoteResultTitle}</div>
      {isRecovered ? (
        <div className="flex items-center gap-2 text-fg">
          <StateChip state="succeeded" />
          <span>{t.taskRemoteResultRecovered}</span>
        </div>
      ) : isInterrupted ? (
        <div className="flex flex-wrap items-center gap-2">
          <StateChip state="interrupted" />
          <span className="text-fg-subtle">{t.taskRemoteResultInterrupted}</span>
          <button
            type="button"
            className="btn btn-xs"
            disabled={busy}
            onClick={() => void handleAction("recheck")}
          >
            {t.taskRemoteResultRecheck}
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs text-status-danger-fg"
            disabled={busy}
            onClick={() => setConfirmAbandon(true)}
          >
            {t.taskRemoteResultAbandon}
          </button>
        </div>
      ) : isTerminatedFailure ? (
        <div className="text-status-danger-fg">
          {diagnosticReasonText(
            errorCode ??
              (recoveryState === "abandoned"
                ? "remote_recovery_abandoned"
                : "remote_result_unavailable"),
            t,
            { locale },
          ) || t.uiTaskFailure}
        </div>
      ) : (
        <div className="flex items-center gap-2 text-fg">
          <StateChip state="generating" showSpinner />
          <span>{t.taskRemoteResultChecking}</span>
        </div>
      )}

      {confirmAbandon && (
        <dialog
          ref={confirmModalRef}
          open
          aria-modal="true"
          className="fixed inset-0 z-50 !m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-[var(--mal-overlay-modal)] p-4 backdrop:bg-transparent"
        >
          <div className="w-full max-w-sm space-y-3 rounded-xl border border-line bg-panel p-4 shadow-modal">
            <p className="text-13 text-fg-heading">{t.taskRemoteResultAbandonConfirm}</p>
            <div className="flex justify-end gap-2">
              <button
                ref={cancelRef}
                type="button"
                className="btn-ghost btn-xs"
                disabled={busy}
                onClick={() => setConfirmAbandon(false)}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                className="btn btn-danger btn-xs"
                disabled={busy}
                onClick={() => void handleAction("abandon")}
              >
                {t.taskRemoteResultAbandon}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </section>
  );
}

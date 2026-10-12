"use client";

import { diagnosticReasonText, findDiagnosticCode } from "@/lib/client/diagnosticCodeText";
/**
 * 任务与记录时间字段的展示件：时间格式化、任务的三段时间、失败详情、模型名脱敏。
 *
 * UI owner：任务页与 Agent 页的时间/失败信息呈现；时间字段由各读模型给出，本文件只负责格式化。
 * 数据通道：props 传入，不取数、不缓存。
 * 响应式：`flex-wrap` 一行排不下就换行，无断点分支；无动画。
 */
import { DICTIONARIES, type Dict, type Locale } from "@/lib/i18n/dictionaries";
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
 * 失败原因默认折叠：摘要显示原因首句（通用文案只在原因为空白时兜底），展开后是全文，
 * 限高滚动且 `break-all` 防止长 token 撑破行宽。
 *
 * 摘要的白话也传全文当 `detail`：词条里的数字（如容量拒绝的窗口与报告输入）只在全文里，
 * 只看首句会留下没替换掉的占位符；替换后再按摘要长度截断。
 */
export function TaskFailureDetails({ reason }: { reason: string }) {
  const { t, locale } = useI18n();
  // 原因里含已登记的码时，详情也显示白话，不把机器码原样摆给用户；其余原因保持全文原样。
  const body = findDiagnosticCode(reason) ? diagnosticReasonText(reason, t, { locale }) : reason;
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

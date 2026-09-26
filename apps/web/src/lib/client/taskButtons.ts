/**
 * 任务按钮的通用判定：活动态、同目标的重复提交检测、失败原因回显与按钮三态。
 *
 * 数据通道：任务行（`useTaskQueue` 或页面自己的任务查询）→ 本模块纯函数 → 按钮的
 * `busy` / `disabled` / 文案。
 * 不变量：
 *   1. 活动态只有 `pending` 与 `running`；终态任务不参与判重。
 *   2. 判重同时比任务类型与关联对象，`model`、`payload` 由调用方决定是否参与——少比一项就
 *      可能把「换模型再生成」误判成重复，导致按钮点不动。
 *   3. 失败回显只取「同一目标最新一条」终态任务：更新的成功会清掉旧失败，不能一直挂着旧错误。
 * 边界：不发起请求，也不决定按钮该不该存在（那是页面的事）。
 */

import { canonicalJsonStringify } from "@markartland/shared/canonicalJson";

/** 判定用的任务行；字段大多可选，因为各调用点的任务行形状并不统一。 */
export interface TaskLike {
  /** 任务 id；判重不看它，只比类型与目标。 */
  id?: string;
  type: string;
  state: string;
  /** 任务作用的对象；null 或省略表示没有关联对象。 */
  relatedObject?: { kind: string; id: string } | null;
  model?: string | null;
  /** 任务创建时的元数据（如分集、目标文档类型），判重时可参与比较。 */
  payload?: Record<string, unknown>;
  /** 失败原因；null 表示没有失败原因。 */
  failureReason?: string | null;
  /** 创建时间，epoch 毫秒；缺省时按 0 参与「最新一条」排序。 */
  createdAt?: number;
}

/** `pending` / `running` 视为活动中的任务。 */
export function isActiveTask(task: TaskLike): boolean {
  return task.state === "pending" || task.state === "running";
}

/**
 * 某个对象最新的提示词生成失败原因，用于在入口处显示上次失败。
 *
 * 只看 `prompt_generation` 且关联对象完全一致的任务，取创建时间最新的一条终态任务；
 * 最新一条是成功（或根本没有）时返回 null——null 的含义是「没有要展示的失败」。
 */
export function latestObjectPromptFailure(
  tasks: TaskLike[],
  relatedObject: { kind: string; id: string },
): string | null {
  const terminal = tasks
    .filter(
      (task) =>
        task.type === "prompt_generation" &&
        (task.state === "failed" || task.state === "succeeded") &&
        relatedObjectKey(task.relatedObject) === relatedObjectKey(relatedObject),
    )
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  return terminal?.state === "failed" ? (terminal.failureReason ?? null) : null;
}

/**
 * 同一目标上有没有还在跑的创作文档任务（按 `payload.target`，给了 `episodeId` 就再收窄到该集）。
 *
 * 用于把生成按钮置为进行中：同一文档同时只该有一个生成任务。
 */
export function isCreativeDocumentTaskActive(
  tasks: TaskLike[],
  target: string,
  episodeId?: string,
): boolean {
  return tasks.some(
    (task) =>
      ACTIVE_TASK_STATES.has(task.state) &&
      task.type === "creative_document_generation" &&
      task.payload?.target === target &&
      (episodeId === undefined || task.payload?.episodeId === episodeId),
  );
}

/**
 * 某个创作文档最新的失败原因；取法与 {@link latestObjectPromptFailure} 相同。
 *
 * 返回 null 表示没有可展示的失败：没有终态任务，或最新一条是成功。
 */
export function latestCreativeDocumentFailure(
  tasks: TaskLike[],
  target: string,
  episodeId?: string,
): string | null {
  const task = tasks
    .filter(
      (candidate) =>
        candidate.type === "creative_document_generation" &&
        candidate.payload?.target === target &&
        (candidate.state === "failed" || candidate.state === "succeeded") &&
        (episodeId === undefined || candidate.payload?.episodeId === episodeId),
    )
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  return task?.state === "failed" ? (task.failureReason ?? null) : null;
}

/** 期望匹配的任务特征；`model` / `payload` 省略即不参与比较。 */
export interface TaskMatch {
  type: string;
  relatedObject?: { kind: string; id: string } | null;
  model?: string | null;
  payload?: Record<string, unknown>;
}

/** 活动态集合；与 `isActiveTask` 同一口径。 */
const ACTIVE_TASK_STATES = new Set(["pending", "running"]);

/**
 * 同一目标上有没有等价的任务在跑，用来防止重复提交。
 *
 * 比较项：类型、关联对象（都用 `kind:id` 归一化）、以及调用方给了才比的 `model` 与 `payload`
 * （payload 走 canonical JSON，键顺序不同不算差异）。
 */
export function isEquivalentTaskActive(tasks: TaskLike[], match: TaskMatch): boolean {
  return tasks.some(
    (task) =>
      ACTIVE_TASK_STATES.has(task.state) &&
      task.type === match.type &&
      relatedObjectKey(task.relatedObject) === relatedObjectKey(match.relatedObject ?? null) &&
      (match.model === undefined || (task.model ?? null) === (match.model ?? null)) &&
      (match.payload === undefined ||
        canonicalJsonStringify(task.payload ?? {}) === canonicalJsonStringify(match.payload)),
  );
}

/**
 * 按钮三态：提交中 > 进行中 > 可用 / 缺前置条件。
 *
 * 提交中与进行中的按钮都 `busy` 且禁用；`disabled` 只在可用档下由调用方给的前置条件决定，
 * 所以「禁用但没转圈」和「忙着」在界面上分得开。文案回退顺序：提交中文案 → 进行中文案 → 默认文案。
 */
export function taskButtonState(input: {
  label: string;
  activeLabel?: string;
  submittingLabel?: string;
  disabled?: boolean;
  active?: boolean;
  submitting?: boolean;
}): { busy: boolean; disabled: boolean; label: string } {
  if (input.submitting) {
    return {
      busy: true,
      disabled: true,
      label: input.submittingLabel ?? input.activeLabel ?? input.label,
    };
  }
  if (input.active) {
    return { busy: true, disabled: true, label: input.activeLabel ?? input.label };
  }
  return { busy: false, disabled: Boolean(input.disabled), label: input.label };
}

/** 已有提示词时显示「重新生成」文案，否则显示「生成」；两种文案都由调用方从字典传入。 */
export function promptButtonLabel(
  labels: { generatePrompt: string; regeneratePrompt: string },
  hasPrompt: boolean,
): string {
  return hasPrompt ? labels.regeneratePrompt : labels.generatePrompt;
}

/** 关联对象的比较键；null 与 undefined 都归空串，即「没有关联对象」。 */
function relatedObjectKey(value: { kind: string; id: string } | null | undefined): string {
  return value ? `${value.kind}:${value.id}` : "";
}

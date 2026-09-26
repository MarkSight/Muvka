/**
 * 任务页内联的实时流预览：把任务映射到流键，再把流里的条目格式化成两行文字。
 *
 * 数据通道：worker 发布到项目级 SSE → `useGenerationStream` → 任务行下方的预览行。
 * 边界：只覆盖任务页展示的几种文本任务，键模板在本文件里另写了一份（队列卡走
 * `taskStreamKey.ts`）；改键时必须两处同步，且与 worker 的发布点一致。
 * 不变量：只有未结束（`pending` / `running`）的任务才订阅，避免给已结束的任务挂一条永远不动的流。
 * 流是实时反馈，任务行与数据库才是事实来源；重连补发归 `generationStream`。
 */

/** 预览关心的任务字段子集；调用方传完整的任务行也能通过。 */
export interface TaskStreamPreviewTask {
  type: string;
  state: string;
  /** 任务作用的对象；null 表示没有可订阅的目标。 */
  relatedObject: { kind: string; id: string } | null;
}

/** 未结束的任务才有实时流可看；已结束的任务返回 null，调用方不订阅。 */
export function taskLiveStreamKey(task: TaskStreamPreviewTask, projectId: string): string | null {
  if (!isTaskUnfinished(task)) return null;
  return taskStreamKey(task, projectId);
}

/**
 * 任务类型到流键；键的拼法与 `generationStreamKey` 保持一致（见文件头边界）。
 *
 * `asset_extraction` 按项目组键（worker 在项目范围内去重资产），其余按关联对象 id；
 * 认不出的类型或缺少关联对象返回 null。
 */
export function taskStreamKey(task: TaskStreamPreviewTask, projectId: string): string | null {
  const id = task.relatedObject?.id;
  switch (task.type) {
    case "chapter_writing":
      return id ? `chapter:${id}` : null;
    case "story_bible_generation":
      return id ? `bible:${id}` : null;
    case "chapter_outline_generation":
      return id ? `outline:${id}` : null;
    case "chapter_event_extraction":
      return id ? `events:${id}` : null;
    case "asset_extraction":
      return `assets:${projectId}`;
    default:
      return null;
  }
}

/** `pending` / `running` 视为未结束；本模块只用它决定要不要订阅流。 */
export function isTaskUnfinished(task: Pick<TaskStreamPreviewTask, "state">): boolean {
  return task.state === "pending" || task.state === "running";
}

/**
 * 把流里的一个条目格式化成两行：`primary` 必给，`secondary` 可能为空串。
 *
 * 非对象或空值返回 null，调用方据此不渲染这一条（流里的条目形状由 worker 决定，认不出就不显示）。
 * 三个字段都取不到时 `primary` 回落 `JSON.stringify` 原文，宁可显示原始 JSON 也不丢条目。
 */
export function formatTaskStreamItem(item: unknown): { primary: string; secondary: string } | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  return {
    primary: firstString(row.title, row.coreEvent, row.name) || JSON.stringify(row),
    secondary: firstString(row.outline, row.description, row.notes),
  };
}

/** 取第一个 trim 后非空的字符串；找不到返回空串，命中时原样返回、不裁空白。 */
function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

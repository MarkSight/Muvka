/**
 * 买量批次页（`promo_batch`）的页面模型：把任务列表与请求状态折算成页面要渲染的状态。
 *
 * 纯函数模块，不碰 React 也不发请求，页面测试直接喂数据断言分支。
 * 边界：只判定状态；判权限靠 `api` 抛出的错误 code（`message`），不重新请求也不读全局状态。
 */

/** 项目任务行在本页用到的字段子集，来源 `/api/projects/{projectId}/tasks`。 */
export interface PromoTaskRow {
  id: string;
  type: string;
  description: string;
  model: string | null;
  state: string;
  /** 任务开始时间，单位 ms（epoch）；null 表示还没有 worker 接手。 */
  startTime: number | null;
  /** 失败原因原文（错误 code 或消息）；null 表示没有失败记录，与「成功」不是同一回事。 */
  failureReason: string | null;
  /** 已经重试过的次数，0 表示首次执行。 */
  retryCount: number;
  /** 任务创建时间，单位 ms（epoch）。 */
  createdAt: number;
  relatedObject: { kind: string; id: string } | null;
}

/** 本页的五个渲染状态；同一时刻只有一个，`ready` 才渲染控制台正文。 */
export type PromoBatchPageState = "loading" | "empty" | "error" | "permission_denied" | "ready";

/**
 * 由加载标记、任务条数与错误折算页面状态。
 *
 * 判定顺序固定为 加载中 → 错误 → 空 → 就绪：首屏请求未返回前不显示错误或空态，避免闪一下「没有任务」。
 * `error` 省略或为 null 表示没有错误；权限类错误归到 `permission_denied`，与普通错误分开渲染。
 */
export function promoBatchPageState(input: {
  isLoading: boolean;
  tasks: readonly PromoTaskRow[];
  error?: Error | null;
}): PromoBatchPageState {
  if (input.isLoading) return "loading";
  if (input.error) {
    return isPermissionDenied(input.error) ? "permission_denied" : "error";
  }
  return input.tasks.length === 0 ? "empty" : "ready";
}

/**
 * 原样返回任务列表（含失败任务），只做一次浅拷贝，不筛选也不排序。
 *
 * 本页展示项目的全部任务；这个函数是「过滤不发生在页面模型层」这条策略的测试出口。
 */
export function visiblePromoTasks<T>(tasks: readonly T[]): T[] {
  return [...tasks];
}

/**
 * 按错误 code 判断是否权限类失败。
 *
 * `api` 抛出的 `Error.message` 要么是服务端写的 `error` code，要么是 `request_failed_<状态码>`，
 * 所以这里逐项全等比较而不是子串匹配，免得把名字里带 forbidden 的其他错误误判成权限问题。
 */
function isPermissionDenied(error: Error): boolean {
  const code = error.message.toLowerCase();
  return [
    "forbidden",
    "permission_denied",
    "unauthorized",
    "request_failed_401",
    "request_failed_403",
  ].some((marker) => code === marker);
}

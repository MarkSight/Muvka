/**
 * production runs 的客户端 API helper：运行列表与单条视图、计划摘要与补丁、决策问答。
 *
 * 数据通道：`ProductionRunWorkspace` 的 react-query → 本模块的 `apiFetch` →
 * `/api/projects/<projectId>/production-runs`、`/plans`、`/plans/patch` 路由。
 * 边界：只做请求与错误归一化；缓存失效、乐观更新与重试调度都归调用方，也不解析模型与凭证。
 * 不变量：每个函数都不抛异常，失败一律装进 `ClientError`；`status === 0` 表示请求没到服务端
 * （网络、CORS、离线），不是 HTTP 状态码。时间戳字段统一 epoch 毫秒。
 * 与 `lib/api.ts` 的 owner 口径对齐：请求全程经 `client/activity` 登记活动状态（非生成路径判定为
 * null，不点亮模型指示灯）；`AbortError` 是主动取消，不落可重试的 `network_error`；401 触发
 * 登录跳转（`client/unauthorizedRedirect`），错误仍原样返回给调用方。
 */

import type { PlanPatch, RunView } from "@markartland/shared";
import { activityKindForRequest, beginActivity } from "./activity";
import { redirectToLogin } from "./unauthorizedRedirect";

// ── 类型 ─────────────────────────────────────────────────────────────────────

/** 运行行的服务端投影：列表与详情共用。 */
export interface RunSummary {
  id: string;
  projectId: string;
  /** 场景 id，取值同 `PlanSummaryData["scenario"]`。 */
  scenario: string;
  planId: string;
  /** 创建这次运行时使用的计划修订号。 */
  planRevision: number;
  /** 运行状态，终态与可暂停态的判定在服务端。 */
  status: string;
  /** 执行方式，创建时由 `createRun` 的 `executionMode` 指定。 */
  executionMode: string;
  /** 本次运行要产出的交付物 id 列表。 */
  expectedDeliverables: string[];
  /** 运行行的修订号；动作请求带 `expectedRevision` 时与它比对，不符返回 409。 */
  revision: number;
  /** 创建时的幂等键：服务端按它加请求正文哈希去重。 */
  requestId: string;
  /** null 表示当前没有被阻塞。 */
  blockedReason: string | null;
  /** 创建时间，epoch 毫秒。 */
  createdAtMs: number;
  /** 最近一次更新时间，epoch 毫秒。 */
  updatedAtMs: number;
}

/** 运行视图：字段定义在 `@markartland/shared` 的 `RunView`，这里只做本地别名。 */
export type RunViewData = RunView;

/** 计划摘要：交付物清单、缺镜头的缺口与各集合计数。 */
export interface PlanSummaryData {
  revision: number;
  scenario: "comic_drama" | "game_promo" | "ad_series";
  workspaceId: string;
  /** 计划引用的快照版本，冻结引用，迁移时不复制字节。 */
  snapshotRefs: string[];
  /** 计划各集合的条目数。 */
  counts: {
    facts: number;
    anchors: number;
    scenes: number;
    shots: number;
    groups: number;
    deliverables: number;
  };
  deliverables: Array<{
    id: string;
    kind: string;
    /** null 表示不限定集。 */
    episode: number | null;
    /** null 表示没有变体标记。 */
    variant: string | null;
    required: boolean;
    requiredShotIds: string[];
  }>;
  /** 缺镜头的交付物；`missingShotIds` 是缺的镜头 id。 */
  gaps: Array<{ deliverableId: string; missingShotIds: string[] }>;
}

/** 计划主体：标识信息加该修订号的摘要。 */
export interface PlanData {
  projectId: string;
  planId: string;
  revision: number;
  scenario: PlanSummaryData["scenario"];
  summary: PlanSummaryData;
}

/** 运行事件流里的一条记录，按 `seq` 递增。 */
export interface RunEventItem {
  /** 运行内递增序号，用于排序与去重。 */
  seq: number;
  /** 事件类型，取值由服务端定义。 */
  type: string;
  /** 事件写入时间，epoch 毫秒。 */
  createdAt: number;
}

/** 运行中等待人工答复的决策及其答复历史。 */
export interface RunDecisionData {
  decisionId: string;
  runId: string;
  kind: string;
  question: string;
  /** 决策快照的哈希；作答时用 `displayedSnapshotHash` 回传，服务端据此拒绝基于旧快照的作答。 */
  snapshotHash: string;
  /** 待作答 / 已作答。 */
  status: "pending" | "resolved";
  /** 每次作答追加一条；`answeredAtMs` 为 epoch 毫秒，`resolution` 取值见 `resolveDecision`。 */
  answers: Array<{
    resolution: string;
    payload: Record<string, unknown>;
    answeredBy: string;
    answeredAtMs: number;
  }>;
  createdAtMs: number;
}

/** 成功分支；`value` 的形状由各端点决定。 */
export interface ClientResult<T> {
  ok: true;
  value: T;
  /** 只在响应体顶层带同名字段时出现，表示服务端命中了幂等去重。 */
  reused?: boolean;
}

/** 失败分支：服务端错误与网络错误都归一化到这里，调用方不用 try/catch。 */
export interface ClientError {
  ok: false;
  /**
   * 稳定 code：服务端响应的 `error` 字段；请求没到达时为 `network_error`，
   * 调用方主动取消（AbortError）时为 `aborted`（不标可重试，与网络失败区分开）。
   */
  error: string;
  /** 给人看的说明，可能来自服务端 `message` 或 `statusText`。 */
  message?: string;
  /** 服务端给出的可重试标记；缺省按不可重试处理。 */
  retryable?: boolean;
  /** HTTP 状态码；0 表示请求没到服务端。 */
  status: number;
}

/** 判别联合：用 `ok` 收窄成功与失败。 */
export type ClientResponse<T> = ClientResult<T> | ClientError;

// ── 内部工具 ───────────────────────────────────────────────────────────────────

/**
 * 带 HTTP 状态与稳定 code 的错误类型；目前 `apiFetch` 直接返回 `ClientError`，
 * 没有调用点抛出或捕获它。
 */
class ProductionApiError extends Error {
  /** 把状态与稳定 code 留在实例上供调用方分支判断；`message` 只是拼给人看的文本。 */
  constructor(
    readonly status: number,
    readonly code: string,
    readonly message: string,
    readonly retryable: boolean,
  ) {
    super(`production API error (${status}): ${code} — ${message}`);
    this.name = "ProductionApiError";
  }
}

/**
 * 发一次 JSON 请求并把结果归一化成 `ClientResponse`，不抛异常。
 *
 * 与 `lib/api.ts` 同口径的三件事：请求全程按路径经 `client/activity` 登记活动状态（`finally` 里
 * 一定注销）；`AbortError` 是调用方主动取消，静默返回 `aborted`、不标可重试，不算网络错误；
 * 401 触发登录跳转（`client/unauthorizedRedirect`），同时错误仍按 `ClientError` 原样返回。
 *
 * 非 2xx 时透传服务端的 `error`、`message`、`retryable`；响应体不是 JSON 就按 `{}` 处理，
 * 错误信息回落到 `statusText`。`fetch` 自身抛错（离线、CORS、DNS）归为 `network_error`、
 * `status: 0`、可重试。
 *
 * 注意 `options.headers` 是整体替换默认头，不会与默认的 `content-type` 合并。
 */
async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<ClientResponse<T>> {
  const activityKind = activityKindForRequest(url, options.method ?? "GET");
  const endActivity = activityKind ? beginActivity(activityKind) : undefined;
  try {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          "content-type": "application/json",
          ...options.headers,
        },
        ...options,
      });
    } catch (error) {
      // AbortError 是调用方主动取消，不算错误：静默返回、不标可重试（对齐 requestJson 的取消语义）。
      if (error instanceof DOMException && error.name === "AbortError") {
        return { ok: false, error: "aborted", status: 0 };
      }
      throw error;
    }

    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
      if (response.status === 401 && typeof window !== "undefined") {
        // 会话失效：回登录页并丢弃内存里的身份/用户态缓存（终态同 AccountDock 登出口径）。
        // 错误本身仍返回给调用方，让挂载中的界面在跳转完成前有稳定的失败态可渲染。
        redirectToLogin(window.location);
      }
      return {
        ok: false,
        error: body.error ?? "unknown_error",
        message: body.message ?? response.statusText,
        retryable: body.retryable ?? false,
        status: response.status,
      };
    }

    return {
      ok: true,
      value: body as T,
      reused: body.reused,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: "network_error",
      message,
      retryable: true,
      status: 0,
    };
  } finally {
    endActivity?.();
  }
}

/** 拼 production-runs 路由的 URL；只编码 `projectId`，后续段用调用方传入的服务端 id 直接拼接。 */
function apiUrl(projectId: string, ...segments: string[]): string {
  const base = `/api/projects/${encodeURIComponent(projectId)}/production-runs`;
  return segments.length > 0 ? `${base}/${segments.join("/")}` : base;
}

// ── API 函数 ─────────────────────────────────────────────────────────────────

/** 拉运行列表；`limit` / `offset` 以条为单位，省略时服务端用默认窗口。 */
export async function fetchRuns(
  projectId: string,
  options?: { limit?: number; offset?: number },
): Promise<ClientResponse<{ runs: RunSummary[] }>> {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.set("limit", String(options.limit));
  if (options?.offset !== undefined) params.set("offset", String(options.offset));
  const qs = params.toString();
  const url = apiUrl(projectId) + (qs ? `?${qs}` : "");
  return apiFetch<{ runs: RunSummary[] }>(url);
}

/** 取当前持久化的计划摘要，纯读；`planId` 省略时用项目当前计划。 */
export async function fetchPlanSummary(
  projectId: string,
  planId?: string,
): Promise<
  ClientResponse<{
    projectId: string;
    planId: string;
    revision: number;
    scenario: PlanData["scenario"];
    summary: PlanSummaryData;
  }>
> {
  const query = planId ? `?planId=${encodeURIComponent(planId)}` : "";
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/plans${query}`);
}

/** 按 id 取单条运行：视图加它的事件列表。 */
export async function fetchRun(
  projectId: string,
  runId: string,
): Promise<ClientResponse<{ view: RunViewData; events: RunEventItem[] }>> {
  const url = apiUrl(projectId, runId);
  return apiFetch<{ view: RunViewData; events: RunEventItem[] }>(url);
}

/**
 * 新建一次运行。
 *
 * 幂等：服务端按 `requestId` 加请求正文哈希去重，命中时返回已有运行并标 `reused`。
 * `expectedRevision` 是计划 CAS 的前置条件，不符返回 409 `version_conflict`（`isRetryable`
 * 把它当作可重试：重新拉摘要再提交即可）。`executionMode` 省略时由服务端取默认值。
 */
export async function createRun(
  projectId: string,
  input: {
    planId: string;
    requestId: string;
    expectedRevision: number;
    deliverableIds: string[];
    executionMode?: "auto" | "preview" | "interactive";
  },
): Promise<ClientResponse<{ run: RunSummary; reused: boolean }>> {
  const url = apiUrl(projectId);
  return apiFetch<{ run: RunSummary; reused: boolean }>(url, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * 给运行提交一个动作。
 *
 * 带 `expectedRevision` 时做修订号 CAS，不符服务端拒绝；`reason` 只在服务端需要记录时使用。
 */
export async function submitAction(
  projectId: string,
  runId: string,
  action: "pause" | "resume" | "cancel",
  reason?: string,
  expectedRevision?: number,
): Promise<
  ClientResponse<{ run: { id: string; status: string; revision: number; updatedAtMs: number } }>
> {
  const url = apiUrl(projectId, runId, "actions");
  return apiFetch(url, {
    method: "POST",
    body: JSON.stringify({
      action,
      reason,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    }),
  });
}

/** 预览结构化计划补丁的落地效果；`mode: "preview"`，服务端不落库。 */
export async function previewPlanPatch(
  projectId: string,
  patch: PlanPatch,
): Promise<ClientResponse<{ preview: Record<string, unknown> }>> {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/plans/patch`, {
    method: "POST",
    body: JSON.stringify({ mode: "preview", patch }),
  });
}

/**
 * 提交审过的计划补丁，服务端做 CAS。
 *
 * `requestId` 同时是幂等键（重复提交返回 `reused`）；返回的 `summary` 可能为 null，
 * 表示服务端这次没有重算摘要，调用方按 null 处理而不是当失败。
 */
export async function commitPlanPatch(
  projectId: string,
  patch: PlanPatch,
  requestId: string,
): Promise<
  ClientResponse<{
    planId: string;
    revision: number;
    reused: boolean;
    summary: PlanSummaryData | null;
  }>
> {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/plans/patch`, {
    method: "POST",
    body: JSON.stringify({ mode: "commit", patch, requestId }),
  });
}

/** 取运行的待处理决策。 */
export async function fetchDecisions(
  projectId: string,
  runId: string,
): Promise<ClientResponse<{ decisions: RunDecisionData[] }>> {
  const url = apiUrl(projectId, runId, "decisions");
  return apiFetch<{ decisions: RunDecisionData[] }>(url);
}

/**
 * 作答一条决策。
 *
 * `displayedSnapshotHash` 必须回传界面当时展示的那一版哈希：服务端比对不上就拒绝，
 * 避免拿旧快照上的答案覆盖新状态。`resolution` 取 `approved` / `revised` / `cancelled`。
 */
export async function resolveDecision(
  projectId: string,
  runId: string,
  input: {
    decisionId: string;
    resolution: "approved" | "revised" | "cancelled";
    answeredBy: string;
    displayedSnapshotHash: string;
    payload?: Record<string, unknown>;
  },
): Promise<ClientResponse<{ decision: RunDecisionData; reused: boolean }>> {
  const url = apiUrl(projectId, runId, "decisions");
  return apiFetch<{ decision: RunDecisionData; reused: boolean }>(url, {
    method: "POST",
    body: JSON.stringify({
      decisionId: input.decisionId,
      resolution: input.resolution,
      answeredBy: input.answeredBy,
      displayedSnapshotHash: input.displayedSnapshotHash,
      payload: input.payload ?? {},
    }),
  });
}

/**
 * 并行拉运行视图与决策，工作区打开时常用。
 *
 * 任一请求失败就返回那个错误，另一侧已经拿到的数据丢弃（调用方按整体失败处理）。
 */
export async function fetchRunWithDecisions(
  projectId: string,
  runId: string,
): Promise<
  ClientResponse<{
    view: RunViewData;
    events: RunEventItem[];
    decisions: RunDecisionData[];
  }>
> {
  const [runResult, decisionsResult] = await Promise.all([
    fetchRun(projectId, runId),
    fetchDecisions(projectId, runId),
  ]);

  if (!runResult.ok) return runResult;
  if (!decisionsResult.ok) return decisionsResult;

  return {
    ok: true,
    value: {
      view: runResult.value.view,
      events: runResult.value.events,
      decisions: decisionsResult.value.decisions,
    },
  };
}

/**
 * 判断一个客户端错误是否值得重试。
 *
 * 可重试 = 服务端标了 `retryable`，或 `status` 为 0（请求没发出）、409（版本冲突，重新取数后可再试）、
 * 503（服务端暂时不可用）。鉴权、参数错误等不在其列；主动取消（`aborted`）也不在——重试一个
 * 被调用方取消的请求违背取消意图，即使它也是 `status: 0`。
 */
export function isRetryable(error: ClientError): boolean {
  if (error.error === "aborted") return false;
  return (
    error.retryable === true || error.status === 0 || error.status === 409 || error.status === 503
  );
}

/**
 * 指数退避的下一次等待时长，单位毫秒。
 *
 * 先按 `baseMs * 2 ** attempt` 增长并封顶 `maxMs`，再加上 ±20% 抖动后二次夹取——不夹的话
 * 已经封顶的值会被抖动顶穿，超过调用方给的上界。
 */
export function retryDelay(attempt: number, baseMs = 1000, maxMs = 30000): number {
  const delay = Math.min(baseMs * 2 ** attempt, maxMs);
  // 加 ±20% 抖动，避免多个调用点同时重试
  const jitter = delay * 0.2 * (Math.random() * 2 - 1);
  // 抖动在指数封顶之后叠加，所以要再夹一次；否则已封顶的值会被抖动顶到 maxMs 之上，
  // 让重连节奏突破调用方给的上界。
  return Math.min(maxMs, Math.max(0, Math.round(delay + jitter)));
}

/**
 * 按指数退避重试一个返回 `ClientResponse` 的异步函数。
 *
 * 成功即返回；遇到不可重试的错误立即返回；每次重试前先等 `retryDelay`，并回调 `onRetry`。
 * 默认 `maxAttempts` 为 3。循环之后还有一次兜底调用，所以最坏情况下 `fn` 会被调用
 * `maxAttempts + 1` 次，多出来的那一次不再回调 `onRetry`。
 */
export async function withRetry<T>(
  fn: () => Promise<ClientResponse<T>>,
  options?: { maxAttempts?: number; onRetry?: (error: ClientError, attempt: number) => void },
): Promise<ClientResponse<T>> {
  const maxAttempts = options?.maxAttempts ?? 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const result = await fn();
    if (result.ok) return result;
    if (!isRetryable(result)) return result;
    if (attempt < maxAttempts - 1) {
      options?.onRetry?.(result, attempt);
      await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt)));
    }
  }
  // 兜底的最后一次尝试
  return fn();
}

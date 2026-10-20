/**
 * 批量提交任务的收尾：汇总服务端返回的创建 / 复用 / 失败，失效受影响的查询，把错误翻译成文案。
 *
 * 数据通道：页面的提交 mutation → 本模块 → i18n 字典与 react-query 缓存。
 * 不变量：
 *   1. 去重由服务端负责（`createOrReuseActive`）；这里只把响应里的 `reused` 反映成 `deduped`，
 *      不自己判重。
 *   2. 失效先动任务列表（key 与 `tasksQueryKey` 一致），再动调用方给的业务键；没传就只失效任务列表。
 *   3. 错误文案按稳定 code 匹配：`api()` 把服务端响应的 `error` 字段原样抛成 `message`，
 *      所以子串匹配能认出被包装过的错误。
 * 边界：不发请求，也不决定要不要弹提示，只算状态与文案。
 */

import type { Dict } from "@/lib/i18n/dictionaries";
import type { QueryClient } from "@tanstack/react-query";
import {
  findDiagnosticCode,
  genericDiagnosticText,
  isDisplayableServerText,
  knownDiagnosticCodeText,
} from "./diagnosticCodeText";
import { invalidateTasksQuery } from "./queryInvalidation";

/** 批量提交接口的响应形状；各字段都可缺，老接口不一定都返回。 */
export interface TaskSubmissionResponse {
  /** 本次提交涉及的全部任务 id（新建加复用）。 */
  taskIds?: string[];
  /** 本次真正新建的任务 id。 */
  createdTaskIds?: string[];
  /** 命中已有活动任务而直接复用的 id。 */
  reusedTaskIds?: string[];
  /** 服务端是否判定整体命中幂等（没有新建）。 */
  deduped?: boolean;
  /** 逐条失败；为空表示全部成功。 */
  failures?: TaskSubmissionFailure[];
}

/** 一条批量失败：用 `id` / `targetId` 定位对象，`message` / `code` / `error` 里第一个有值的当原因。 */
export interface TaskSubmissionFailure {
  id?: string;
  /** 生成对象的展示名与轨道入口的完整准入事实。 */
  name?: string;
  admission?: { details?: Record<string, unknown> };
  targetId?: string;
  message?: string;
  code?: string;
  error?: string;
  /** 路由分流类失败随码返回的数值参数（引用数 / 档位容量），用于组句，不是展示文案。 */
  referenceCount?: number;
  max?: number;
  /**
   * 准入类失败随码返回的判定事实（分集 id、审计状态、主导审计项等）。连续性准入的
   * `continuity_confirmation_required` 靠里面的 `episodeId` 定位要写确认记忆的分集——
   * 资产生成是项目级的，入口自己不知道目标属于哪一集。
   */
  details?: Record<string, unknown>;
}

/** 折算后的提交摘要，供提示条与计数展示。 */
export interface TaskSubmissionSummary {
  /** 涉及的任务总数。 */
  taskCount: number;
  /** 新建数。 */
  createdCount: number;
  /** 复用数。 */
  reusedCount: number;
  /** 服务端标了去重，或确实复用了已有任务。 */
  deduped: boolean;
  failures: TaskSubmissionFailure[];
  hasFailures: boolean;
}

/**
 * 把提交响应折算成界面要的计数。
 *
 * 响应为 null / undefined（还没提交）时全部按 0 处理，不抛错。`deduped` 在服务端标了字段或有
 * 复用任务时为真，因为两种情况对用户是同一件事：这次没有新建任务。
 */
export function summarizeTaskSubmission(
  response: TaskSubmissionResponse | null | undefined,
): TaskSubmissionSummary {
  const taskCount = response?.taskIds?.length ?? 0;
  const createdCount = response?.createdTaskIds?.length ?? 0;
  const reusedCount = response?.reusedTaskIds?.length ?? 0;
  const failures = response?.failures ?? [];
  return {
    taskCount,
    createdCount,
    reusedCount,
    deduped: Boolean(response?.deduped || reusedCount > 0),
    failures,
    hasFailures: failures.length > 0,
  };
}

/**
 * 提交成功后的缓存失效：先无效化任务列表，再逐个失效调用方给的键。
 *
 * `queryKeys` 省略时只刷任务列表；传的是 `[key, ...]` 的数组（如 `["episode-assets", projectId]`），
 * 由调用方决定哪些业务视图会因为这次提交变化。
 */
export function invalidateTaskSubmissionQueries(
  queryClient: QueryClient,
  projectId: string,
  queryKeys: readonly (readonly unknown[])[] = [],
): void {
  invalidateTasksQuery(queryClient, projectId);
  for (const queryKey of queryKeys) {
    queryClient.invalidateQueries({ queryKey: queryKey as unknown[] });
  }
}

/**
 * 把提交错误的原始 message 映射成当前语言的提示。
 *
 * 先走统一诊断码注册表（`diagnosticCodeText`，含连续性、模型未配置、创作文档准入、技能路由四类、
 * 骨架硬失败等已登记的码），再认注册表之外的旧文本分支（模型连接不可用、派生路由的
 * `source_not_found` / `idempotency_conflict` / `capability_conflict` / `workflow_missing`、
 * 技能路由设置的 `skill_route_conflict` 等 owner 码），都不中就把服务端原文显示出来；
 * 原文也为空时用 `operationFailed` 兜底。
 */
export function taskSubmissionErrorMessage(error: unknown, t: Dict): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  // 统一诊断码映射（连续性三类、模型未配置、引用容量等）；owner 见 `diagnosticCodeText`。
  const diagnosticCode = findDiagnosticCode(message);
  const diagnostic = diagnosticCode ? knownDiagnosticCodeText(diagnosticCode, t) : null;
  if (diagnostic) return diagnostic;
  // 注册表之前的旧通道，只留给「形态上不是码」或尚未登记的 owner 码：它们靠子串认出被包装过的错误
  // （`api()` 把响应体的 `error` 字段原样抛成 message）。已登记进 `DIAGNOSTIC_ENTRIES` 的码必须从这里
  // 删掉——同一个码留两套真相，改一处忘一处就再也说不清哪条生效。加分支前先问：这个码能登记吗？
  if (message.includes("model_connection_unavailable")) return t.errModelConnectionUnavailable;
  // 派生（variant/extend/regenerate）与模板派生路由的 owner 失败码；码表见对应 route 的错误注释。
  if (message.includes("source_not_found")) return t.errSourceNotFound;
  if (message.includes("invalid_relation")) return t.errInvalidRelation;
  if (message.includes("invalid_transition")) return t.errInvalidTransition;
  if (message.includes("invalid_recipe")) return t.errInvalidRecipe;
  if (message.includes("capability_conflict")) return t.errCapabilityConflict;
  if (message.includes("workflow_missing")) return t.errWorkflowMissing;
  if (message.includes("idempotency_conflict")) return t.errIdempotencyConflict;
  // 设置页技能路由矩阵的保存冲突（409，同键同优先级）。
  if (message.includes("skill_route_conflict")) return t.errSkillRouteConflict;
  if (message.includes("input_version_missing") || message.includes("input_version_forbidden")) {
    return t.errInputVersionUnavailable;
  }
  if (message.includes("source_media_missing")) return t.errSourceMediaMissing;
  if (message.includes("network_unreachable")) return t.errNetwork;
  if (!message) return t.operationFailed;
  // 没有词条的机器码或中文原文不原样露给用户。
  return isDisplayableServerText(message) ? message : genericDiagnosticText(t);
}

/** 单条失败的原因文案；重载：省略 `t` 时只回落到服务端原文。 */
export function failureMessage(failure: TaskSubmissionFailure): string;
/** 单条失败的原因文案；给了 `t` 时优先按稳定 code 取本地化提示。 */
export function failureMessage(failure: TaskSubmissionFailure, t: Dict): string;
/**
 * 实现：`code` / `error` / `message` 依次交给统一诊断码映射（`diagnosticCodeText`，含原因文本里夹带的码）；
 * 没有词条时能读的服务端原文照旧展示，机器码与中文原文回退通用「生成失败」，不露原码；
 * 都没有才按 `targetId` → `id` 回落，全空时给 `operationFailed`
 * 字典兜底（省略 `t` 的旧形状回落 `"Failed"`，仅供既有测试形状使用，生产调用方均传 `t`）。
 * 第二个参数容忍传数字（既有调用形状的兼容），此时一律走回落文案。
 */
export function failureMessage(failure: TaskSubmissionFailure, t?: Dict | number): string {
  if (typeof t === "number" || !t) {
    // 兼容旧调用形状（生产调用方均传 t）：无字典上下文时只回落原文链。
    return (
      failure.message ?? failure.error ?? failure.code ?? failure.targetId ?? failure.id ?? "Failed"
    );
  }
  const params = { referenceCount: failure.referenceCount, max: failure.max };
  // 先认码本身，再认原因文本里夹带的码；翻译归 `diagnosticCodeText`。
  for (const candidate of [failure.code, failure.error, failure.message]) {
    if (!candidate) continue;
    const known =
      knownDiagnosticCodeText(candidate, t, params) ??
      (() => {
        const embedded = findDiagnosticCode(candidate);
        return embedded ? knownDiagnosticCodeText(embedded, t, params) : null;
      })();
    if (known) return known;
  }
  // 没有词条：能读的服务端原文照旧展示；机器码与中文原文不露给用户，回退通用「生成失败」。
  let sawUnreadable = false;
  for (const candidate of [failure.message, failure.error, failure.code]) {
    if (!candidate) continue;
    if (isDisplayableServerText(candidate)) return candidate;
    sawUnreadable = true;
  }
  if (sawUnreadable) return genericDiagnosticText(t);
  return failure.targetId ?? failure.id ?? t.operationFailed;
}

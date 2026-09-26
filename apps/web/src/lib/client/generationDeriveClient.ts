/**
 * 生成派生的客户端接口：从已有候选结果派生一次新的生成。
 *
 * 数据通道：本模块 → `POST /api/generations/derive`（经 `requestJson`，保留结构化错误体）→ 服务端按
 * `sourceCandidateId` 加操作创建新的请求/尝试并排入执行任务。
 * 支持三种操作：`variant` 变体、`extend` 延长、`regenerate` 重跑。
 * @see docs/designs/2026-09-13-首页规范与owner回归.md（F-017 派生三动作）
 */

import { requestJson } from "../api";

/** 派生操作：出变体、延长原结果、按同参数重跑。 */
export type DeriveOperation = "variant" | "extend" | "regenerate";

/** 一次派生提交的输入。 */
export interface DeriveInput {
  /** 源候选输出的 ID；派生请求挂在它的血统下。 */
  sourceCandidateId: string;
  /** 覆盖冻结配方里的字段；缺省沿用源配方的取值。 */
  recipeOverrides?: Record<string, unknown>;
  /**
   * 本次提交的幂等键：同键同内容会重放同一个请求/任务，不会执行两次（D-002）。
   * 由调用方按用户动作生成，每次动作一个新键。
   */
  clientRequestId?: string;
}

/** 派生提交的结果，都是可用于跳转与订阅的稳定 ID。 */
export interface DeriveResult {
  requestId: string;
  attemptId: string;
  threadId: string;
  operation: DeriveOperation;
  taskId: string;
  /** 命中幂等键而复用了已有请求（本次没有新建）时为 true。 */
  reused: boolean;
}

/**
 * 从源候选创建一个派生生成请求。
 *
 * 失败语义：优先抛响应体里的稳定错误码（`source_not_found` 404、`idempotency_conflict` 409、
 * `capability_conflict` / `workflow_missing` / `invalid_recipe` 等 422，见 derive 路由的码表），
 * 让 `taskSubmissionErrorMessage` 的映射能命中；body 缺 `error` 字段（网络失败、非 JSON 响应体）
 * 时回落 `derive_failed_<status>`。
 */
export async function createDerivation(
  input: DeriveInput & { operation: DeriveOperation },
): Promise<DeriveResult> {
  const result = await requestJson<DeriveResult, { error?: string }>("/api/generations/derive", {
    method: "POST",
    json: {
      sourceCandidateId: input.sourceCandidateId,
      operation: input.operation,
      recipeOverrides: input.recipeOverrides ?? {},
      ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
    },
  });
  if (!result.ok) {
    throw new Error(result.failure.body?.error || `derive_failed_${result.failure.status}`);
  }
  return result.data;
}

import type { DomainErrorCode } from "./contracts";

/**
 * 领域错误码到 HTTP 状态码的稳定映射；route 适配层用它把 `DomainFailure` 翻成 `NextResponse`，
 * 避免每个 route 各写一份 status 决策。
 *
 * 映射契约（改这里等于改对外 API 契约，前端错误分支依赖它）：
 *   - 400 `invalid_input` / `invalid_relation` / `candidate_not_backfillable`：请求体、参数或引用关系不合法；
 *   - 404 `not_found`：目标资源不存在，或存在但不属于当前项目（两种情况刻意不区分，避免探测他人资源）；
 *   - 409 `version_conflict` / `invalid_transition` / `already_exists` / `continuity_unavailable`：
 *     版本冲突、状态机不允许的迁移、唯一约束冲突、连贯性读模型不可用（确认与修复都必须等可审计）；
 *   - 500 `operation_failed`：服务端故障；是否重试看 `DomainFailure.retryable`，与状态码无关。
 * 错误响应体仍用错误码本身（不是状态码）区分分支。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件不写表，注释里也不得出现调用形态的表写入。
 */
export function domainErrorStatus(code: DomainErrorCode): number {
  switch (code) {
    case "invalid_input":
    case "invalid_relation":
    case "candidate_not_backfillable":
      return 400;
    case "not_found":
      return 404;
    case "version_conflict":
    case "invalid_transition":
    case "already_exists":
    case "continuity_unavailable":
    case "skeleton_source_locked":
      return 409;
    case "operation_failed":
      return 500;
  }
}

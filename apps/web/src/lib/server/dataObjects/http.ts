import type { DomainErrorCode } from "./contracts";

// 领域错误码到 HTTP 状态码的稳定映射。route adapter 用这个把 DomainFailure
// 翻译成 NextResponse，避免每个 route 各写一份 status 决策。
//
// 映射依据：
//   400 invalid_input / invalid_relation       - 请求体或参数不合法
//   404 not_found                               - 目标资源不存在
//   409 version_conflict / invalid_transition  - 状态机冲突或版本冲突
//   409 already_exists                          - 唯一约束冲突
//   500 operation_failed                        - 服务器内部故障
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
      return 409;
    case "operation_failed":
      return 500;
  }
}

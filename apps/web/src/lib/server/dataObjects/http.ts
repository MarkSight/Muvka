import type { DomainErrorCode } from "./contracts";

export function domainErrorStatus(code: DomainErrorCode): number {
  switch (code) {
    case "invalid_input":
    case "invalid_relation":
      return 400;
    case "not_found":
      return 404;
    case "already_exists":
    case "version_conflict":
    case "invalid_transition":
      return 409;
    case "operation_failed":
      return 500;
  }
}

import { type ProjectChange, collectProjectChanges } from "@markartland/shared";

export type OperationActor = "user" | "agent" | "worker" | "system";

export type OperationSource = "api" | "agent_tool" | "canvas" | "task" | "recovery" | "maintenance";

export interface OperationContext {
  projectId?: string;
  actor: OperationActor;
  source: OperationSource;
  operationId: string;
  expectedVersion?: number;
}

export type DomainErrorCode =
  | "invalid_input"
  | "not_found"
  | "invalid_relation"
  | "version_conflict"
  | "invalid_transition"
  | "already_exists"
  | "candidate_not_backfillable"
  | "operation_failed";

export interface DomainSuccess<T> {
  ok: true;
  value: T;
  changes: ProjectChange[];
  version?: number;
  reused?: boolean;
}

export interface DomainFailure {
  ok: false;
  code: DomainErrorCode;
  message: string;
  retryable: boolean;
  details?: unknown;
}

export type DomainResult<T> = DomainSuccess<T> | DomainFailure;

export function createOperationContext(input: OperationContext): OperationContext {
  const operationId = input.operationId.trim();
  if (!operationId) throw new Error("operationId must not be blank");
  if (input.projectId !== undefined && !input.projectId.trim()) {
    throw new Error("projectId must not be blank when provided");
  }
  if (input.expectedVersion !== undefined && input.expectedVersion < 0) {
    throw new Error("expectedVersion must be non-negative when provided");
  }
  return { ...input, operationId };
}

export function domainSuccess<T>(
  value: T,
  changes: ProjectChange[] = [],
  metadata: { version?: number; reused?: boolean } = {},
): DomainSuccess<T> {
  return {
    ok: true,
    value,
    changes: collectProjectChanges(changes),
    ...(metadata.version === undefined ? {} : { version: metadata.version }),
    ...(metadata.reused === undefined ? {} : { reused: metadata.reused }),
  };
}

export function domainFailure(
  code: DomainErrorCode,
  message: string,
  options: { retryable?: boolean; details?: unknown } = {},
): DomainFailure {
  return {
    ok: false,
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.details === undefined ? {} : { details: options.details }),
  };
}

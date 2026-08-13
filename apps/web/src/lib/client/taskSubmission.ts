import type { Dict } from "@/lib/i18n/dictionaries";
import type { QueryClient } from "@tanstack/react-query";
import { invalidateTasksQuery } from "./queryInvalidation";

export interface TaskSubmissionResponse {
  taskIds?: string[];
  createdTaskIds?: string[];
  reusedTaskIds?: string[];
  deduped?: boolean;
  failures?: TaskSubmissionFailure[];
}

export interface TaskSubmissionFailure {
  id?: string;
  targetId?: string;
  message?: string;
  code?: string;
  error?: string;
}

export interface TaskSubmissionSummary {
  taskCount: number;
  createdCount: number;
  reusedCount: number;
  deduped: boolean;
  failures: TaskSubmissionFailure[];
  hasFailures: boolean;
}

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

export function taskSubmissionErrorMessage(error: unknown, t: Dict): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (message.includes("continuity_blocked")) return t.errContinuityBlocked;
  if (message.includes("continuity_confirmation_required")) {
    return t.errContinuityRequiresConfirmation;
  }
  if (message.includes("continuity_unavailable")) return t.errContinuityUnavailable;
  if (message.includes("model_not_configured")) return t.errModelNotConfigured;
  if (message.includes("invalid_input")) return t.errInvalidInput;
  if (message.includes("Failed to fetch") || message.includes("NetworkError")) {
    return t.errNetwork;
  }
  return message || t.operationFailed;
}

export function failureMessage(failure: TaskSubmissionFailure): string;
export function failureMessage(failure: TaskSubmissionFailure, t: Dict): string;
export function failureMessage(failure: TaskSubmissionFailure, t?: Dict | number): string {
  const code = failure.code ?? failure.error ?? failure.message;
  if (typeof t !== "number" && t && code === "continuity_blocked") return t.errContinuityBlocked;
  if (typeof t !== "number" && t && code === "continuity_confirmation_required") {
    return t.errContinuityRequiresConfirmation;
  }
  if (typeof t !== "number" && t && code === "continuity_unavailable") {
    return t.errContinuityUnavailable;
  }
  return (
    failure.message ?? failure.error ?? failure.code ?? failure.targetId ?? failure.id ?? "Failed"
  );
}

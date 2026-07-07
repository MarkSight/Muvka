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

export function taskSubmissionErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (message.includes("model_not_configured"))
    return "Model is not configured for this operation.";
  if (message.includes("invalid_input")) return "The request is missing required input.";
  if (message.includes("Failed to fetch") || message.includes("NetworkError")) {
    return "Network error. Please retry.";
  }
  return message || fallback;
}

export function failureMessage(failure: TaskSubmissionFailure): string {
  return (
    failure.message ?? failure.error ?? failure.code ?? failure.targetId ?? failure.id ?? "Failed"
  );
}

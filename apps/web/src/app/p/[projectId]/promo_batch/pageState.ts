export interface PromoTaskRow {
  id: string;
  type: string;
  description: string;
  model: string | null;
  state: string;
  startTime: number | null;
  failureReason: string | null;
  retryCount: number;
  createdAt: number;
  relatedObject: { kind: string; id: string } | null;
}

export type PromoBatchPageState = "loading" | "empty" | "error" | "permission_denied" | "ready";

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

/** Keep every task from the existing project task endpoint, including failures. */
export function visiblePromoTasks<T>(tasks: readonly T[]): T[] {
  return [...tasks];
}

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

import type { QueryClient } from "@tanstack/react-query";

export function invalidateQuery(queryClient: QueryClient, key: readonly unknown[]): () => void {
  return () => {
    queryClient.invalidateQueries({ queryKey: key as unknown[] });
  };
}

export function invalidateTasksQuery(queryClient: QueryClient, projectId: string): void {
  queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
}

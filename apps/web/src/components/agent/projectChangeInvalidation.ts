import type { ProjectChange } from "@markartland/shared";

interface QueryLike {
  queryKey: readonly unknown[];
}

type QueryClientLike = {
  invalidateQueries(input: {
    queryKey?: unknown[];
    predicate?: (query: QueryLike) => boolean;
  }): unknown;
};

/**
 * Refresh every on-screen view that could reflect a just-written change.
 *
 * This used to translate each change `domain` to a specific queryKey — a map
 * that silently drifted out of sync with the pages it was meant to refresh. New
 * keys (e.g. `canvas-*`) were never added, so those pages never updated live;
 * and a change that arrived without a mapped domain refreshed only `overview`,
 * leaving the actual content stale. The result was the reported bug: the agent
 * returns data, but nothing refreshes until you navigate away and back.
 *
 * Instead we invalidate *every* query scoped to this project. React Query only
 * refetches queries with active observers (its default `refetchType: "active"`),
 * which is just the visible page plus the agent panel — so this is a couple of
 * requests, not a refetch storm. Inactive queries are marked stale and refetch
 * the next time their page mounts (see `refetchOnMount` in AppProviders). No
 * page can be forgotten, and new pages need no registration here.
 *
 * The agent chat's own queries are excluded from the broad sweep: they are
 * driven by the chat's streaming lifecycle (onFinish / stop), and a background
 * refetch mid-stream could disturb it. agent_history changes are still honored
 * explicitly so a new session's title and the conversation list flip in at once.
 */
export function invalidateProjectChanges(
  queryClient: QueryClientLike,
  projectId: string,
  changes?: ProjectChange[],
): void {
  // Usage is global (its key is not project-scoped) but reflects project work.
  queryClient.invalidateQueries({ queryKey: ["usage"] });

  queryClient.invalidateQueries({
    predicate: (query) =>
      isProjectScoped(query.queryKey, projectId) && !isAgentChatKey(query.queryKey),
  });

  if (
    changes?.some((change) => change.domain === "agent_history" && change.projectId === projectId)
  ) {
    queryClient.invalidateQueries({ queryKey: ["agent-history", projectId] });
    queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
  }
}

function isProjectScoped(queryKey: readonly unknown[], projectId: string): boolean {
  return queryKey.includes(projectId);
}

function isAgentChatKey(queryKey: readonly unknown[]): boolean {
  const head = queryKey[0];
  return head === "agent-history" || head === "agent-conversations";
}

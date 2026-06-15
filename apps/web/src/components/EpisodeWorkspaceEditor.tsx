"use client";

import { MarkdownEditor } from "@/components/MarkdownEditor";
import { api } from "@/lib/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

interface Workspace {
  id: string;
  kind: string;
  content: string;
  version: number;
  updatedAt: number;
}

/**
 * One episode-scoped production workspace (projectId + scriptEpisodeId +
 * kind). Renders as formatted markdown; explicit editing snapshots the
 * previous version.
 */
export function EpisodeWorkspaceEditor({
  projectId,
  episodeId,
  kind,
}: {
  projectId: string;
  episodeId: string;
  kind: string;
}) {
  const queryClient = useQueryClient();
  const queryKey = ["episode-workspace", projectId, episodeId, kind];
  const workspace = useQuery({
    queryKey,
    queryFn: () =>
      api<{ workspace: Workspace | null }>(
        `/api/projects/${projectId}/episodes/${episodeId}/workspaces/${kind}`,
      ),
    refetchInterval: 5000,
  });

  const save = useMutation({
    mutationFn: (content: string) =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/workspaces/${kind}`, {
        method: "PUT",
        json: { content },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
    },
  });

  return (
    <MarkdownEditor
      key={`${episodeId}-${kind}`}
      content={workspace.data?.workspace?.content ?? ""}
      saving={save.isPending}
      onSave={({ content }) => save.mutateAsync(content)}
      heightClass="min-h-[55vh]"
      mentionProjectId={projectId}
      toolbar={
        <span className="text-xs text-zinc-500">v{workspace.data?.workspace?.version ?? 0}</span>
      }
    />
  );
}

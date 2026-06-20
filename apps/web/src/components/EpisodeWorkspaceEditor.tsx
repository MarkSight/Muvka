"use client";

import { MarkdownEditor } from "@/components/MarkdownEditor";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

interface Workspace {
  id: string;
  kind: string;
  content: string;
  version: number;
  updatedAt: number;
}

function workspaceHeading(kind: string, t: ReturnType<typeof useI18n>["t"]) {
  switch (kind) {
    case "shooting_plan":
      return t.shootingPlan;
    case "asset_list":
      return t.assetList;
    case "storyboard_table":
      return t.storyboardTable;
    case "storyboard_panel":
      return t.storyboardPanel;
    case "video_tracks":
      return t.videoTracks;
    default:
      return kind;
  }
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
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const queryKey = ["episode-workspace", projectId, episodeId, kind];
  const workspace = useQuery({
    queryKey,
    queryFn: () =>
      api<{ workspace: Workspace | null }>(
        `/api/projects/${projectId}/episodes/${episodeId}/workspaces/${kind}`,
      ),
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

  // Shooting plans stream live from the agent (keyed by the episode id the
  // production surface has selected). Other workspaces have no live producer.
  const stream = useGenerationStream(
    kind === "shooting_plan" ? `shooting_plan:${episodeId}` : null,
  );

  if (workspace.isLoading) {
    return <LoadingPanel label={t.loading} className="min-h-[55vh]" />;
  }

  return (
    <MarkdownEditor
      key={`${episodeId}-${kind}`}
      content={workspace.data?.workspace?.content ?? ""}
      heading={workspaceHeading(kind, t)}
      saving={save.isPending}
      onSave={({ content }) => save.mutateAsync(content)}
      heightClass="min-h-[55vh]"
      mentionProjectId={projectId}
      streaming={stream ? { text: stream.text, active: isStreaming(stream) } : undefined}
      toolbar={
        <span className="text-xs text-zinc-500">v{workspace.data?.workspace?.version ?? 0}</span>
      }
    />
  );
}

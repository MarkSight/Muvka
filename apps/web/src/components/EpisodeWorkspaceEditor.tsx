"use client";

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { api } from "@/lib/api";
import {
  isStreaming,
  useGenerationStream,
  useGenerationStreamsByPrefix,
} from "@/lib/client/generationStream";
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
  episodeNumber,
}: {
  projectId: string;
  episodeId: string;
  kind: string;
  /** The human-readable episode number (e.g. 3 for EP3). When provided, the
   *  workspace editor also subscribes to the `ep#N` placeholder stream key
   *  so it shows live output even when the bridge hadn't yet resolved the real
   *  id at the time the stream key was minted. */
  episodeNumber?: number;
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
        json: {
          content,
          ...(workspace.data?.workspace
            ? { expectedVersion: workspace.data.workspace.version }
            : {}),
        },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
    },
  });

  // Shooting plans stream live from the agent. Subscribe by real episode id
  // (preferred — used once the bridge has resolved ep#N → real id) and also by
  // the ep#N placeholder so earlier deltas emitted before resolution are shown.
  const streamById = useGenerationStream(
    kind === "shooting_plan" ? `shooting_plan:${episodeId}` : null,
  );
  const streamByNum = useGenerationStream(
    kind === "shooting_plan" && episodeNumber != null ? `shooting_plan:ep#${episodeNumber}` : null,
  );
  // All shooting_plan streams from the prefix (catches any variant key that
  // doesn't match either of the above, e.g. "surface").
  const allShootingPlanStreams = useGenerationStreamsByPrefix(
    kind === "shooting_plan" ? "shooting_plan:" : "__none__:",
  );
  // Pick the most informative live stream: real-id first, then ep#N, then any
  // other active stream from the prefix (e.g. "surface").
  const stream = (() => {
    if (isStreaming(streamById) || streamById) return streamById;
    if (isStreaming(streamByNum) || streamByNum) return streamByNum;
    // Fall back to any actively streaming shooting_plan slice.
    const active = allShootingPlanStreams.find((s) => isStreaming(s));
    return active ?? null;
  })();

  if (workspace.isLoading) {
    return <LoadingPanel label={t.loading} className="min-h-[55vh]" />;
  }
  const content = workspace.data?.workspace?.content ?? "";

  return (
    <MarkdownEditor
      key={`${episodeId}-${kind}`}
      content={content}
      heading={workspaceHeading(kind, t)}
      saving={save.isPending}
      onSave={({ content }) => save.mutateAsync(content)}
      heightClass="min-h-[55vh]"
      mentionProjectId={projectId}
      streaming={stream ? { text: stream.text, active: isStreaming(stream) } : undefined}
      viewToolbar={
        kind === "shooting_plan" &&
        !content.trim() &&
        !isStreaming(stream) && (
          <CreativeDocumentGenerateButton
            projectId={projectId}
            episodeId={episodeId}
            target="shooting_plan"
          />
        )
      }
      toolbar={
        <span className="text-xs text-zinc-500">v{workspace.data?.workspace?.version ?? 0}</span>
      }
    />
  );
}

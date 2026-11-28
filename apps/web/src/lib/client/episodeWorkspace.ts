import { api } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";

interface EpisodeWorkspace {
  id: string;
  kind: string;
  content: string;
  version: number;
  updatedAt: number;
}

export function useEpisodeWorkspace(
  projectId: string,
  episodeId: string,
  kind: string,
  enabled = true,
) {
  return useQuery({
    queryKey: ["episode-workspace", projectId, episodeId, kind],
    queryFn: () =>
      api<{ workspace: EpisodeWorkspace | null }>(
        `/api/projects/${projectId}/episodes/${episodeId}/workspaces/${kind}`,
      ),
    enabled,
  });
}

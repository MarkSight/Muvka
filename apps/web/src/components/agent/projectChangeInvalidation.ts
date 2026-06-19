import type { ProjectChange } from "@markartland/shared";

type QueryClientLike = {
  invalidateQueries(input: { queryKey: unknown[] }): unknown;
};

export function invalidateProjectChanges(
  queryClient: QueryClientLike,
  projectId: string,
  changes: ProjectChange[] | undefined,
): void {
  if (!changes?.length) {
    invalidateBaseProjectQueries(queryClient, projectId);
    return;
  }

  invalidateBaseProjectQueries(queryClient, projectId);
  for (const change of changes) {
    if (change.projectId !== projectId) continue;
    switch (change.domain) {
      case "novels":
        queryClient.invalidateQueries({ queryKey: ["novels", projectId] });
        break;
      case "story_bible":
        queryClient.invalidateQueries({ queryKey: ["bible", projectId] });
        queryClient.invalidateQueries({ queryKey: ["novel-bible", projectId] });
        break;
      case "novel_memory":
        queryClient.invalidateQueries({ queryKey: ["novelMemory", projectId] });
        break;
      case "chapters":
        queryClient.invalidateQueries({ queryKey: ["chapters", projectId] });
        if (change.objectId) {
          queryClient.invalidateQueries({ queryKey: ["chapter", projectId, change.objectId] });
        } else {
          queryClient.invalidateQueries({ queryKey: ["chapter", projectId] });
        }
        break;
      case "chapter_events":
        queryClient.invalidateQueries({ queryKey: ["events", projectId] });
        queryClient.invalidateQueries({ queryKey: ["chapters", projectId] });
        break;
      case "character_bios":
      case "worldbuilding":
      case "episode_outlines":
      case "creative_memory":
        queryClient.invalidateQueries({ queryKey: ["overview", projectId] });
        break;
      case "script_workspace":
        queryClient.invalidateQueries({ queryKey: ["workspace", projectId] });
        if (change.workspaceKind) {
          queryClient.invalidateQueries({
            queryKey: ["workspace", projectId, change.workspaceKind],
          });
        }
        break;
      case "script_episodes":
        queryClient.invalidateQueries({ queryKey: ["episodes", projectId] });
        break;
      case "episode_workspace":
        if (change.scriptEpisodeId && change.workspaceKind) {
          queryClient.invalidateQueries({
            queryKey: [
              "episode-workspace",
              projectId,
              change.scriptEpisodeId,
              change.workspaceKind,
            ],
          });
        }
        break;
      case "assets":
      case "derived_assets":
        queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
        if (change.scriptEpisodeId) {
          queryClient.invalidateQueries({
            queryKey: ["episode-assets", projectId, change.scriptEpisodeId],
          });
        }
        break;
      case "storyboards":
        if (change.scriptEpisodeId) {
          queryClient.invalidateQueries({
            queryKey: ["episode-storyboard-table", projectId, change.scriptEpisodeId],
          });
          queryClient.invalidateQueries({
            queryKey: ["episode-storyboards", projectId, change.scriptEpisodeId],
          });
        } else {
          queryClient.invalidateQueries({ queryKey: ["episode-storyboard-table", projectId] });
          queryClient.invalidateQueries({ queryKey: ["episode-storyboards", projectId] });
        }
        break;
      case "video_tracks":
        if (change.scriptEpisodeId) {
          queryClient.invalidateQueries({
            queryKey: ["episode-tracks", projectId, change.scriptEpisodeId],
          });
        }
        break;
      case "tasks":
        queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
        break;
      case "agent_history":
        queryClient.invalidateQueries({ queryKey: ["agent-history", projectId] });
        queryClient.invalidateQueries({ queryKey: ["agent-history", projectId, "active"] });
        // The conversation list shows each session's title, which the server
        // derives from the first user message and saves at turn_started. Refresh
        // it here so a brand-new "新对话" flips to its real title immediately,
        // not only when the turn finishes.
        queryClient.invalidateQueries({ queryKey: ["agent-conversations", projectId] });
        if (change.objectId) {
          queryClient.invalidateQueries({
            queryKey: ["agent-history", projectId, change.objectId],
          });
        }
        break;
    }
  }
}

function invalidateBaseProjectQueries(queryClient: QueryClientLike, projectId: string): void {
  queryClient.invalidateQueries({ queryKey: ["usage"] });
  queryClient.invalidateQueries({ queryKey: ["overview", projectId] });
}

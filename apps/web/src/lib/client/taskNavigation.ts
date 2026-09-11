/** Shared result navigation for task list, queue and resume recap. */
export function taskNavigationPath(
  projectId: string,
  object: { kind: string; id: string } | null,
  payload?: Record<string, unknown>,
): string | null {
  if (!object) return null;
  const routes: Record<string, string> = {
    asset: "assets",
    derived_asset: "assets",
    storyboard: "production",
    storyboard_image: "production",
    video_track: "production",
    chapter: "novel",
    novel: "novel",
    script_episode: "production",
  };
  const route = routes[object.kind];
  if (!route) return null;
  const query = new URLSearchParams({ objectKind: object.kind, objectId: object.id });
  if (route === "production") {
    const episode =
      object.kind === "script_episode"
        ? object.id
        : (payload?.scriptEpisodeId ?? payload?.episodeId);
    if (typeof episode === "string") query.set("scriptEpisodeId", episode);
    const kind =
      object.kind === "video_track"
        ? "videoTrack"
        : object.kind === "script_episode"
          ? "episode"
          : "storyboard";
    query.set("focus", `${kind}:${object.id}`);
  }
  return `/p/${encodeURIComponent(projectId)}/${route}?${query.toString()}`;
}

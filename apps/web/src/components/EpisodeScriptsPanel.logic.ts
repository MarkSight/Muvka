export function episodeEditorKey(episode: { id: string; version: number }): string {
  return `${episode.id}-${episode.version}`;
}

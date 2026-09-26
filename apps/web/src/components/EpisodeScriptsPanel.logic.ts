/**
 * 剧集编辑器的 React key：`{id}-{version}`。
 *
 * 只由 id 与版本号决定，内容不参与——版本没变（只是本地草稿在改）就不重建编辑器，正在输入的内容不会被
 * 冲掉；版本变了（保存成功或外部改写）才换 key 重建并重新读取内容。`EpisodeScriptsPanel.test.ts` 锁定
 * 这个形状。
 */
export function episodeEditorKey(episode: { id: string; version: number }): string {
  return `${episode.id}-${episode.version}`;
}

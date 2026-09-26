/**
 * 任务到结果页的路径映射：任务页、队列卡与回顾横幅共用，免得三处各写一套跳转规则。
 *
 * 数据通道：任务的 `relatedObject` 与 `payload` → 本模块 → 链接 `href`。
 * 不变量：认不出的目标种类返回 null，调用方据此退回任务页（链接始终可用）；production 路由
 * 额外带 `focus` 与 `scriptEpisodeId`，用于落到具体行并高亮。
 */

/**
 * 拼任务结果页路径；`object` 为 null 或种类没有对应页面时返回 null。
 *
 * 种类到路由：`asset` / `derived_asset` → `assets`，`storyboard` / `storyboard_image` /
 * `video_track` / `script_episode` → `production`，`chapter` / `novel` → `novel`。
 * production 路由会补两个查询参数：`scriptEpisodeId`（分集，取 `payload.scriptEpisodeId`
 * 或 `payload.episodeId`，`script_episode` 用自己的 id）与 `focus`
 * （`videoTrack:<id>` / `episode:<id>` / 其余按 `storyboard:<id>`）。路径段做 URL 编码。
 */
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

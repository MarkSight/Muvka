"use client";

/**
 * 试听播放器：原生 `<audio controls>`，音频走受控媒体路由（`/api/projects/:id/media?path=`）。
 *
 * 数据通道：音色库 / 音效库视图里的 Data Root 相对引用 → `resolveMediaSrc` → 本组件。
 * 状态：没有可用引用时不渲染（调用方负责说明"没有试听"）；`preload="none"` 避免一屏几十条音频同时拉取。
 * 响应式：宽度跟随容器；动画：无。设计稿 §7.7 的圆形播放键 + 波形条需要波形数据，现阶段使用原生控件。
 */
import { resolveMediaSrc } from "@/components/MediaPreview";

export function AuditionPlayer({
  projectId,
  path,
  label,
}: {
  projectId: string;
  path: string | null | undefined;
  /** 读屏器名称，通常是音色 / 音效的名字。 */
  label: string;
}) {
  const src = resolveMediaSrc(projectId, path);
  if (!src) return null;
  return (
    // biome-ignore lint/a11y/useMediaCaption: 试听的是合成音色与音效，没有字幕轨
    <audio controls preload="none" aria-label={label} src={src} className="h-8 w-full min-w-0" />
  );
}

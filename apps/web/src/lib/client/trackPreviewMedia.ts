/*
 * 视频轨主预览位该显示什么（D-004、D-005）。纯函数：不碰 React，也不查数据；归口在这里，
 * 制作页与测试才共用同一条规则，不各自重算。
 * 设计来源 `docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md`。
 */

/** 主预览位要渲染的媒体：路径、类型与它自身的状态。 */
export interface TrackPreviewMedia {
  /** null 表示这一位没有可显示的媒体（失败轨不拿分镜图冒充结果）。 */
  src: string | null;
  kind: "video" | "image";
  /** 正在展示的那个媒体自身的状态，不是外层轨道或任务的状态。 */
  state: string;
}

/**
 * 两条规则，按顺序判定：
 *
 *  - 有选定成片就用它：成片带自己的状态，所以之后一次重生成失败不会把用户已经选好的视频藏起来。
 *  - 轨道失败且没有成片就什么都不显示：分镜首帧在任务进行中当占位图没问题，
 *    但顶着「失败」徽标显示会被当成一个真实结果，所以整张拿掉。
 */
export function trackPreviewMedia(input: {
  /** 轨道行状态；只有 `failed` 会改变呈现，其他状态只借用它的值作为 `state`。 */
  trackState: string;
  /** 分镜首帧路径；null 或 undefined 都表示没有这张图。 */
  storyboardImagePath: string | null | undefined;
  /** 当前选定的成片；`filePath` 为 null 表示没有可用成片，`state` 缺省按成功处理。 */
  result?: { filePath: string | null; state?: string } | null;
}): TrackPreviewMedia {
  if (input.result?.filePath) {
    return { src: input.result.filePath, kind: "video", state: input.result.state ?? "succeeded" };
  }
  if (input.trackState === "failed") return { src: null, kind: "image", state: "failed" };
  return { src: input.storyboardImagePath ?? null, kind: "image", state: input.trackState };
}

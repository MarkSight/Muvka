/**
 * 媒体位该渲染成什么：成片、失败提示还是占位框。
 *
 * 纯函数模块：无 React、无 DOM、无网络。`MediaPreview` 是唯一调用方，其他界面都经它拿到这个结论；
 * 分支表见 `docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md` 第 1～5 行，
 * 用例见 `mediaFailureView.test.ts`。
 */

/** `media` = 挂载媒体元素；`failure` = 只显示失败提示；`placeholder` = 等结果或加载重试中的占位。 */
export type MediaRenderMode = "media" | "failure" | "placeholder";

/**
 * 由状态、有无来源和加载结果决定渲染方式。
 *
 * 失败过的生成绝不显示图片：`state === "failed"` 优先于一切，包括上一轮成功留下的 `src` 或从邻近
 * 对象借来的替代帧——此时不挂任何媒体元素，因此既不发请求，也不会闪半帧。
 * 调用方若确实有成功结果要展示（如某次尝试成功），必须传那条结果自己的状态，而不是外层任务的状态。
 * `succeeded` + `hasSrc` + 加载失败走到 `placeholder`：这是暂时性加载错误，等重试。
 */
export function resolveMediaRenderMode(input: {
  state?: string;
  hasSrc: boolean;
  loadFailed: boolean;
}): MediaRenderMode {
  if (input.state === "failed") return "failure";
  if (input.hasSrc && !input.loadFailed) return "media";
  return "placeholder";
}

/**
 * 能不能起临时重试定时器。
 *
 * 已知失败的生成永不重试——磁盘上根本没有东西可等；没有来源（`hasSrc` 为假）时也不重试。
 */
export function shouldRetryMediaLoad(input: {
  state?: string;
  hasSrc: boolean;
  loadFailed: boolean;
}): boolean {
  return input.loadFailed && input.hasSrc && input.state !== "failed";
}

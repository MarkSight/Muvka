/**
 * 本地视频 2K 档的补足步骤：先按原生像素面积渲染，再用 ffmpeg 放大到 1440 短边。
 *
 * 背景（首页生成卡 2026-09-24）：本地 MiniMax H3 在训练像素面积（768×1344）出片，原生 2K 需要
 * Context-IR → 768P → Regenerate-2K 这条还没部署的链路。所以 2K 档先原生渲染，再由本模块放大
 * （lanczos + 轻 unsharp、高质量 x264、音频流直接 copy），让短边真的是 1440 px；composer 把该档
 * 标成「768P 生成 + 超分」，避免被当成原生 2K 渲染。
 *
 * 单位：目标短边单位 px，来自共享的档位换算（2K 折算 1440），不是固定放大倍率；768 到 1440
 * 即约 1.875 倍。
 */

import { basename, dirname, extname, join } from "node:path";
import { materializeForProvider, toDataRef } from "@markartland/db";
import { resolutionShortEdge } from "@markartland/shared";
import { runFfmpeg } from "./ffmpeg";

/**
 * Local 2K "高清" delivery (首页生成卡 2026-09-24).
 *
 * Local MiniMax H3 renders at its trained pixel area (768×1344); a native 2K
 * pass needs the Context-IR → 768P → Regenerate-2K pipeline, which is not
 * deployed. The 2K tier therefore renders natively and is then upscaled by
 * ffmpeg (lanczos + light unsharp, high-quality x264, audio stream copied) so
 * the short edge really is 1440 px. The composer labels the tier as
 * "768P 生成 + 超分" so it is never mistaken for a native 2K render.
 */

/** 本地 ComfyUI 视频里要走超分这一步的档位；目前只有 2K。 */
export const LOCAL_UPSCALED_TIERS = new Set(["2K"]);

/**
 * 20260926 图片规格对齐即梦: the local image graph renders at its trained
 * ~1 MP area, so EVERY declared K tier (标清 1.5K / 高清 2K / 超清 4K) is a
 * native render + still upscale to the tier's real short edge — the image
 * mirror of LOCAL_UPSCALED_TIERS above.
 */
export const LOCAL_UPSCALED_IMAGE_TIERS = new Set(["1.5K", "2K", "4K"]);

/**
 * 放大用的 ffmpeg 参数。
 *
 * 缩放表达式把短边提到 `shortEdge`、长边按源画幅跟随（`-2` 保证偶数，h264 要求）；`unsharp`
 * 用来补 lanczos 放大的软度，取值 0.45 是轻量档；`crf 17` + `preset medium` 是高质量档，
 * 超分本来就是为了画质，不再省这点时间；音频直接 `copy` 不重编码，避免二次损失；
 * `-movflags +faststart` 让成片能边下边播。
 */
export function upscaleArgs(sourcePath: string, outputPath: string, shortEdge: number): string[] {
  // 短边拉到目标值，长边跟着源画幅走（`-2` 保持偶数）。
  const scale = `scale='if(gt(iw,ih),-2,${shortEdge})':'if(gt(iw,ih),${shortEdge},-2)':flags=lanczos`;
  return [
    "-y",
    "-i",
    sourcePath,
    "-vf",
    `${scale},unsharp=5:5:0.45:5:5:0`,
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "17",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "copy",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}

/** Still-image upscale args: one frame, no codec muxing, PNG container. */
export function upscaleImageArgs(
  sourcePath: string,
  outputPath: string,
  shortEdge: number,
): string[] {
  const scale = `scale='if(gt(iw,ih),-2,${shortEdge})':'if(gt(iw,ih),${shortEdge},-2)':flags=lanczos`;
  return [
    "-y",
    "-i",
    sourcePath,
    "-frames:v",
    "1",
    "-vf",
    `${scale},unsharp=5:5:0.45:5:5:0`,
    outputPath,
  ];
}

/**
 * 把一条本地视频放大到指定档位的短边，返回新的 data ref。
 *
 * 输出与源文件同目录，文件名加 `-<档位小写>` 后缀；源文件与档位相同会互相覆盖（同名），
 * 所以调用方要保证同一源只对每个档位跑一次。
 * `deps.run` 只用于测试注入；正常走 `runFfmpeg`。返回的是 data ref，不是宿主路径。
 */
export async function upscaleCreationVideo(
  sourceRef: string,
  resolution: string,
  deps: { run?: (args: string[]) => Promise<unknown> } = {},
): Promise<string> {
  const sourcePath = materializeForProvider(sourceRef);
  const outputPath = join(
    dirname(sourcePath),
    `${basename(sourcePath, extname(sourcePath))}-${resolution.toLowerCase()}.mp4`,
  );
  const run = deps.run ?? ((args: string[]) => runFfmpeg(args));
  await run(upscaleArgs(sourcePath, outputPath, resolutionShortEdge(resolution)));
  return toDataRef(outputPath);
}

/** Image variant of `upscaleCreationVideo` — same short-edge rule, PNG out. */
export async function upscaleCreationImage(
  sourceRef: string,
  resolution: string,
  deps: { run?: (args: string[]) => Promise<unknown> } = {},
): Promise<string> {
  const sourcePath = materializeForProvider(sourceRef);
  const outputPath = join(
    dirname(sourcePath),
    `${basename(sourcePath, extname(sourcePath))}-${resolution.toLowerCase()}.png`,
  );
  const run = deps.run ?? ((args: string[]) => runFfmpeg(args));
  await run(upscaleImageArgs(sourcePath, outputPath, resolutionShortEdge(resolution)));
  return toDataRef(outputPath);
}

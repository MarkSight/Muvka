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

/** Tiers delivered through this upscale step on local ComfyUI video. */
export const LOCAL_UPSCALED_TIERS = new Set(["2K"]);

/**
 * 20260926 图片规格对齐即梦: the local image graph renders at its trained
 * ~1 MP area, so EVERY declared K tier (标清 1.5K / 高清 2K / 超清 4K) is a
 * native render + still upscale to the tier's real short edge — the image
 * mirror of LOCAL_UPSCALED_TIERS above.
 */
export const LOCAL_UPSCALED_IMAGE_TIERS = new Set(["1.5K", "2K", "4K"]);

export function upscaleArgs(sourcePath: string, outputPath: string, shortEdge: number): string[] {
  // Short edge → target, long edge follows the source aspect (-2 keeps it even).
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
  return ["-y", "-i", sourcePath, "-frames:v", "1", "-vf", `${scale},unsharp=5:5:0.45:5:5:0`, outputPath];
}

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

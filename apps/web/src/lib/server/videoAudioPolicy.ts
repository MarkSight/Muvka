/**
 * 生成视频入库前的去音轨后处理（D-307）。
 *
 * 为什么存在：MiniMax H3 这类原生音视频模型会按画面自己编一段人声（2026-10-07 样片 40 的 ASR
 * 是模型编出的含糊中文），人声 / 音效 / 配乐应在合成阶段按镜头音轨策略（`ShotAudioPlan`）统一加。
 * 是否去音轨由调用方按镜头显式传入，本文件不读任何全局设置；去音轨用 `-c:v copy -an`，画面字节不重编码，
 * 先写临时文件再 rename，失败时原文件保持不变。
 *
 * 入口：首次入库在 `workers.ts:runVideoGeneration`，恢复入库在 `videoRemoteRecovery.ts`，都在写 succeeded 之前调用。
 */
import { rename, rm } from "node:fs/promises";
import { runFfmpeg } from "./ffmpeg";

/** 去音轨的 ffmpeg 参数：视频流原样复制，丢弃全部音频流。 */
export function buildStripAudioFfmpegArgs(inputPath: string, outputPath: string): string[] {
  return ["-y", "-i", inputPath, "-map", "0:v", "-c:v", "copy", "-an", outputPath];
}

/**
 * 就地去掉视频文件的音轨：先写同目录临时文件再 rename 覆盖，ffmpeg 失败时原文件不动并清掉临时文件。
 * `absolutePath` 必须是已落盘的本地视频（`materializeForProvider` 之后的路径）。
 */
export async function stripVideoAudioInPlace(
  absolutePath: string,
  run: typeof runFfmpeg = runFfmpeg,
): Promise<void> {
  const extensionIndex = absolutePath.lastIndexOf(".");
  const temporaryPath =
    extensionIndex > 0
      ? `${absolutePath.slice(0, extensionIndex)}.mute${absolutePath.slice(extensionIndex)}`
      : `${absolutePath}.mute`;
  try {
    await run(buildStripAudioFfmpegArgs(absolutePath, temporaryPath), {});
    await rename(temporaryPath, absolutePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

/** 入库后处理失败的带码错误：`code` 是诊断码，`message` 以码开头并保留原始原因。 */
export class VideoIngestPostprocessError extends Error {
  readonly code = "video_audio_strip_failed";

  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`video_audio_strip_failed: ${detail}`, { cause });
    this.name = "VideoIngestPostprocessError";
  }
}

/**
 * 视频入库前后处理的唯一入口（D-215）：首次入库与恢复入库都必须经过这里，之后新增的转码、校验也只加在这里。
 *
 * `stripAudio` 由调用方按镜头音轨策略决定，为假则不动文件。
 * `wholeTrack` 为假表示该文件只是多镜头轨的一个片段，拼接要用它的音轨，所以不静音；静音在拼接产物上做一次。
 * 失败抛 {@link VideoIngestPostprocessError}，原文件不变；调用方不得以未处理的文件写 `succeeded`。
 * `localPath` 必须是已落盘的本地绝对路径。
 */
export async function finalizeVideoForIngest(
  input: { localPath: string; wholeTrack: boolean; stripAudio: boolean },
  run: typeof runFfmpeg = runFfmpeg,
): Promise<{ audioStripped: boolean }> {
  if (!input.wholeTrack || !input.stripAudio) {
    return { audioStripped: false };
  }
  try {
    await stripVideoAudioInPlace(input.localPath, run);
  } catch (error) {
    throw new VideoIngestPostprocessError(error);
  }
  return { audioStripped: true };
}

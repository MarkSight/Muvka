/**
 * 视频原生音频策略：保留（`keep`，默认）或静音（`mute`）。
 *
 * 为什么存在：MiniMax H3 这类原生音视频模型会按画面自己编一段人声（2026-10-07 样片 40 的 ASR
 * 是模型编出的含糊中文），台词应由 TTS 负责。选 `mute` 后，生成完成的视频在入库前被无损去掉音轨，
 * 之后 `productionAudio.prepareAudio` 探测不到原生音频，自然回落到 TTS 音源（旧流程）。
 *
 * 数据通道：设置页 → `/api/settings/video-audio` → `settings` 表 → `finalizeVideoForIngest`（首次入库在
 * `workers.ts:runVideoGeneration`，恢复入库在 `videoRemoteRecovery.ts`，都在写 succeeded 之前调用）。
 * 边界：全局一份，所有项目共用；只处理轨道视频生成，不碰创作台（private creation）路径。
 * 去音轨用 `-c:v copy -an`，画面字节不重编码；先写临时文件再 rename，失败时原文件保持不变。
 */
import { rename, rm } from "node:fs/promises";
import { type MarkArtLandDb, settings } from "@markartland/db";
import { eq } from "drizzle-orm";
import { runFfmpeg } from "./ffmpeg";

export const VIDEO_NATIVE_AUDIO_POLICIES = ["keep", "mute"] as const;
export type VideoNativeAudioPolicy = (typeof VIDEO_NATIVE_AUDIO_POLICIES)[number];

const KEY = "video_native_audio_policy";

/** 读策略；没有记录或值不认识都按 `keep`，不让坏值意外静音整部片。 */
export function readVideoNativeAudioPolicy(db: MarkArtLandDb): VideoNativeAudioPolicy {
  const row = db.select().from(settings).where(eq(settings.key, KEY)).get();
  return row?.value === "mute" ? "mute" : "keep";
}

/** 写策略（按 key upsert）。 */
export function writeVideoNativeAudioPolicy(
  db: MarkArtLandDb,
  policy: VideoNativeAudioPolicy,
): VideoNativeAudioPolicy {
  db.insert(settings)
    .values({ key: KEY, value: policy })
    .onConflictDoUpdate({ target: settings.key, set: { value: policy } })
    .run();
  return policy;
}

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
 * `wholeTrack` 为假表示该文件只是多镜头轨的一个片段，拼接要用它的音轨，所以不静音；静音在拼接产物上做一次。
 * 失败抛 {@link VideoIngestPostprocessError}，原文件不变；调用方不得以未处理的文件写 `succeeded`。
 * `localPath` 必须是已落盘的本地绝对路径。
 */
export async function finalizeVideoForIngest(
  db: MarkArtLandDb,
  input: { localPath: string; wholeTrack: boolean },
  run: typeof runFfmpeg = runFfmpeg,
): Promise<{ audioStripped: boolean }> {
  if (!input.wholeTrack || readVideoNativeAudioPolicy(db) !== "mute") {
    return { audioStripped: false };
  }
  try {
    await stripVideoAudioInPlace(input.localPath, run);
  } catch (error) {
    throw new VideoIngestPostprocessError(error);
  }
  return { audioStripped: true };
}

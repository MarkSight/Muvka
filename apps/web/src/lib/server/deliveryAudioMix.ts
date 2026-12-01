/**
 * 交付合成的分层 stem 构建（D-309 / D-417 / D-418）：把冻结的 `audio` 与 TTS 产物落成对白 / 环境 / 配乐三条 stem，
 * 并产出外挂 `.srt` 与 `cc_by` 署名清单。
 *
 * 数据通道：时间线条目（轨、起点、时长、冻结的 `audio`）→ 本模块 →
 *   - 对白：各分镜的 TTS 预混（`audioPath`）按成片时间线摆放 → `buildStemMixFfmpegArgs`；
 *   - 环境：`planTimelineStems` 展开冻结的床与音效，床套场景交叉淡化 → `buildStemMixFfmpegArgs`；
 *   - 配乐：同上，带冻结的淡入淡出；
 *   - 字幕：`loadShotDialogueLines` 的 TTS 实测时间轴 + 镜头偏移 → `buildSrt`（不烧录）；
 *   - 署名：冻结引用的条目里 `cc_by` 的 → `buildSoundAttributionText`。
 * 三条 stem 的时长都等于成片总长、时间零点与视频一致（`buildStemMixFfmpegArgs` 负责补齐 / 截断）。
 * 缺素材不阻断：冻结引用的媒体版本拿不到文件记 `sound_file_missing`，其余照常；模型自带音轨不在这里出现。
 * 边界：只读库；stem 写在 `createWorkDir()` 建的工作目录里（有 stem 要写时才建），用完调 `cleanup()`。
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { type MuvkaDb, materializeForProvider, mediaAssetVersions, storyboards } from "@muvka/db";
import { and, eq, inArray } from "drizzle-orm";
import { listSoundEntries } from "./dataObjects/soundLibraryCommands";
import { type DeliveryAudioWarning, layoutItemShots } from "./deliveryAudioPlan";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import {
  type SubtitleCue,
  buildSoundAttributionText,
  buildSrt,
  parseTimelineAudioFreeze,
  planTimelineStems,
} from "./deliveryTimeline";
import {
  type CompositeAudioStems,
  type StemItem,
  buildStemMixFfmpegArgs,
  runFfmpeg,
  withSceneCrossfade,
} from "./ffmpeg";
import { loadShotDialogueLines } from "./shotDialogueTimeline";
import { staleDialogueAudioIds } from "./storyboardDialogueAudio";

/** 场景切换处床的交叉淡化时长，ms（与 `ambientPlan` 的 `sceneFadeMs` 同值）。 */
const SCENE_CROSSFADE_MS = 300;

/** 一个时间线条目在成片上的位置与它冻结的 `audio`。 */
export interface DeliveryMixItem {
  videoTrackId: string;
  startMs: number;
  durationMs: number;
  audio: Record<string, unknown>;
}

export interface DeliveryMixDeps {
  /** stem 预混用的 ffmpeg 执行器；默认 {@link runFfmpeg}。 */
  runFfmpeg?: (args: string[]) => Promise<unknown>;
  /** 量一段本地音频的时长（毫秒）；默认用 ffprobe。 */
  probeDurationMs?: (absolutePath: string) => Promise<number>;
}

export interface DeliveryMix {
  /** 实际生成的 stem 文件；没有对应素材的层缺席。 */
  stems: CompositeAudioStems;
  /** 外挂字幕正文（UTF-8，调用方写文件）；没有台词为空串。 */
  srt: string;
  /** 与 `srt` 同源的字幕 cue（成片时间线，毫秒），供出厂门禁校验时序。 */
  cues: SubtitleCue[];
  /** `cc_by` 署名清单；没有为空串。 */
  attribution: string;
  /** 冻结时记下的警告 + 这次合成发现的缺文件。 */
  warnings: DeliveryAudioWarning[];
  /** 删除工作目录里的 stem。 */
  cleanup: () => void;
}

async function defaultProbeDurationMs(absolutePath: string): Promise<number> {
  const probe = await probeDeliveryMedia({ mediaPath: absolutePath });
  const seconds = probe.status === "available" ? probe.facts.durationSec : null;
  if (!seconds || seconds <= 0) throw new Error("sound_file_duration_unreadable");
  return Math.round(seconds * 1000);
}

function frozenWarnings(audio: Record<string, unknown>): DeliveryAudioWarning[] {
  const qa = audio.qa as { warnings?: unknown } | undefined;
  return Array.isArray(qa?.warnings) ? (qa.warnings as DeliveryAudioWarning[]) : [];
}

/**
 * 构建一次交付合成需要的分层 stem、字幕与署名。`totalMs` 是成片总长；`workDir` 是已存在的临时目录。
 */
export async function buildDeliveryMix(
  db: MuvkaDb,
  projectId: string,
  items: readonly DeliveryMixItem[],
  totalMs: number,
  createWorkDir: () => string,
  deps: DeliveryMixDeps = {},
): Promise<DeliveryMix> {
  const run = deps.runFfmpeg ?? ((args: string[]) => runFfmpeg(args));
  const probeDurationMs = deps.probeDurationMs ?? defaultProbeDurationMs;
  const warnings: DeliveryAudioWarning[] = items.flatMap((item) => frozenWarnings(item.audio));
  const stems: CompositeAudioStems = {};

  // 对白 stem 与字幕：按条目内每个分镜的位置摆放 TTS 预混 / 逐句时间轴。
  const dialogueItems: StemItem[] = [];
  const cues: SubtitleCue[] = [];
  for (const item of items) {
    for (const layout of layoutItemShots(db, projectId, item)) {
      const shotStart = item.startMs + layout.offsetMs;
      const row = db
        .select({
          id: storyboards.id,
          audioPath: storyboards.audioPath,
          videoDesc: storyboards.videoDesc,
        })
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, layout.storyboardId)))
        .get();
      if (!row || staleDialogueAudioIds(db, projectId, [row]).has(row.id)) continue;
      const audioPath = row.audioPath;
      if (audioPath) {
        const path = materializeForProvider(audioPath);
        const fileDurationMs = await probeDurationMs(path);
        dialogueItems.push({
          path,
          fileDurationMs,
          startMs: shotStart,
          durationMs: fileDurationMs,
        });
      }
      for (const line of loadShotDialogueLines(db, projectId, layout.storyboardId)) {
        cues.push({
          startMs: shotStart + line.startMs,
          endMs: shotStart + line.endMs,
          text: line.text,
        });
      }
    }
  }

  // 环境 / 配乐：冻结的 audio 展开成 stem 素材清单。
  const wantedVersionIds = [
    ...new Set(
      items.flatMap((item) => {
        const freeze = parseTimelineAudioFreeze(item.audio);
        return freeze
          ? [
              freeze.ambient?.mediaVersionId,
              freeze.music?.mediaVersionId,
              ...freeze.sfx.map((s) => s.mediaVersionId),
            ].filter((id): id is string => Boolean(id))
          : [];
      }),
    ),
  ];
  const versionRows = new Map(
    (wantedVersionIds.length > 0
      ? db
          .select({
            id: mediaAssetVersions.id,
            dataRef: mediaAssetVersions.dataRef,
            durationMs: mediaAssetVersions.durationMs,
          })
          .from(mediaAssetVersions)
          .where(inArray(mediaAssetVersions.id, wantedVersionIds))
          .all()
      : []
    ).map((row) => [row.id, row] as const),
  );
  const versionFiles = new Map<string, { path: string; durationMs: number }>();
  for (const [id, row] of versionRows) {
    const path = materializeForProvider(row.dataRef);
    versionFiles.set(id, {
      path,
      durationMs: row.durationMs ?? (await probeDurationMs(path)),
    });
  }
  const planned = planTimelineStems(
    items.map((item) => ({
      startMs: item.startMs,
      durationMs: item.durationMs,
      audio: item.audio,
    })),
    (id) => versionFiles.get(id) ?? null,
  );
  for (const mediaVersionId of planned.missing) {
    warnings.push({ code: "sound_file_missing", mediaVersionId });
  }

  let workDir: string | null = null;
  const mixStem = async (name: "dialogue" | "ambient" | "music", stemItems: StemItem[]) => {
    if (stemItems.length === 0) return;
    workDir ??= createWorkDir();
    const outputPath = join(workDir, `${name}.wav`);
    await run(buildStemMixFfmpegArgs({ totalMs, items: stemItems, outputPath }));
    stems[name] = outputPath;
  };
  const beds = planned.ambient
    .filter((stemItem) => stemItem.loop)
    .sort((a, b) => a.startMs - b.startMs);
  const oneShots = planned.ambient.filter((stemItem) => !stemItem.loop);
  await mixStem("dialogue", dialogueItems);
  await mixStem("ambient", [...withSceneCrossfade(beds, SCENE_CROSSFADE_MS), ...oneShots]);
  await mixStem("music", planned.music);

  // 署名：冻结引用的条目里 cc_by 的。
  const usedEntryIds = new Set(
    items.flatMap((item) => {
      const freeze = parseTimelineAudioFreeze(item.audio);
      return freeze
        ? [
            freeze.ambient?.entryId,
            freeze.music?.entryId,
            ...freeze.sfx.map((s) => s.entryId),
          ].filter((id): id is string => Boolean(id))
        : [];
    }),
  );
  const attribution = buildSoundAttributionText(
    listSoundEntries(db, {
      projectId,
      actor: "worker",
      source: "task",
      operationId: "delivery_mix",
    })
      .filter((entry) => usedEntryIds.has(entry.id))
      .map((entry) => ({
        entryId: entry.id,
        title: entry.title || entry.category,
        license: entry.license as { kind: string; attribution?: string },
      })),
  );

  return {
    stems,
    srt: buildSrt(cues),
    cues,
    attribution,
    warnings,
    cleanup: () => {
      if (workDir) rmSync(workDir, { recursive: true, force: true });
    },
  };
}

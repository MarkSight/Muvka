/**
 * 对白镜头的视频路线（D-305）：H3 studio 的对白镜头改走口型图，并按台词实测时长对齐镜头时长。
 *
 * 数据通道：轨的成员分镜 → `ShotAudioPlan`（有画内说话人才算对白镜头）→ 该分镜的 TTS 预混与逐句时间轴
 * （`runTtsGeneration` 的产出）→ {@link planDialogueVideoRoute} → `runVideoGeneration` 换模型、送音频、改时长。
 * 边界：只读库与预混文件，不写任何行；不提交任何生成。
 *
 * 能力口径：口型图的音频驱动只做到「部分验证」（2026-10 D-304 实验：单人单句发声起止可跟随，
 * 双人交替与音频长于镜头的裁剪未验证），所以这里只在条件全部满足时切换，其余一律保持原 i2v 路线；
 * 无论走哪条路线，模型输出音轨都由 `trackAudioPlan` 的判定去掉，人声只用 TTS stem。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type MuvkaDb, materializeForProvider, storyboards } from "@muvka/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@muvka/providers";
import { and, eq } from "drizzle-orm";
import { encodeModelRef } from "./llm";
import { planShotTiming } from "./shotAudioPlan";
import { loadShotDialogueLines } from "./shotDialogueTimeline";
import { staleDialogueAudioIds } from "./storyboardDialogueAudio";
import { loadStoryboardAudioPlan, trackStoryboardIds } from "./trackAudioPlan";

/** 只有这个模型的对白镜头会切到口型图；首尾帧等其他 H3 档位口型图接不了尾帧，保持原路线。 */
const LIPSYNC_SOURCE_MODEL = "comfyui-minimax-h3-studio-i2v";
const LIPSYNC_MODEL = "comfyui-minimax-h3-studio-lipsync";
/** H3 档位允许的最短整秒时长。 */
const MIN_SHOT_SEC = 4;

export interface DialogueVideoRoute {
  /** 口型图的模型引用（带工作流 pin）。 */
  modelRef: string;
  /** 本镜台词预混（data ref），作为 `audio_follow` 素材送入。 */
  audioRef: string;
  /** 预混内容的 sha256，进输入指纹：台词变了指纹就变。 */
  audioHash: string;
  /** 按台词实测时长对齐后的镜头整秒时长。 */
  durationSec: number;
}

/**
 * 判定一条轨要不要走口型图；不走返回 null。
 *
 * 切换条件（全部满足）：当前是 H3 studio i2v；轨只有一个分镜（多镜头拼接轨每镜头的台词归属未定）；
 * 该分镜有画内说话人的台词；已有 TTS 预混与逐句时间轴（还没配音的镜头无从对齐）。
 * 台词需时超过帧网格上限时抛 `dialogue_overflow`，不截断台词；是否拆镜由分镜校验与人工决定。
 */
export function planDialogueVideoRoute(
  db: MuvkaDb,
  input: { projectId: string; trackId: string; modelName: string },
): DialogueVideoRoute | null {
  if (input.modelName !== LIPSYNC_SOURCE_MODEL) return null;
  const storyboardIds = trackStoryboardIds(db, input.projectId, input.trackId);
  const storyboardId = storyboardIds[0];
  if (storyboardIds.length !== 1 || !storyboardId) return null;
  const plan = loadStoryboardAudioPlan(db, input.projectId, storyboardId);
  if (plan.mode !== "tts_driven" || !plan.hasInFrameSpeaker) return null;
  const row = db
    .select({
      id: storyboards.id,
      audioPath: storyboards.audioPath,
      videoDesc: storyboards.videoDesc,
    })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, input.projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!row || staleDialogueAudioIds(db, input.projectId, [row]).has(row.id)) return null;
  const audioPath = row.audioPath;
  const lines = loadShotDialogueLines(db, input.projectId, storyboardId);
  if (!audioPath || lines.length === 0) return null;

  const timing = planShotTiming(
    lines.map((line) => ({ ms: line.endMs - line.startMs, speaker: line.speaker })),
  );
  if (timing.overflow) {
    throw new Error(
      `dialogue_overflow: dialogue needs ${timing.needMs} ms, longer than one shot can hold; split the shot`,
    );
  }
  return {
    modelRef: encodeModelRef(
      "comfyui",
      `${LIPSYNC_MODEL}:${COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoLipsync}`,
    ),
    audioRef: audioPath,
    audioHash: createHash("sha256")
      .update(readFileSync(materializeForProvider(audioPath)))
      .digest("hex"),
    durationSec: Math.max(MIN_SHOT_SEC, Math.ceil(timing.durationMs / 1000)),
  };
}

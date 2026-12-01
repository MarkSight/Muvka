/**
 * 轨 / 分镜 → 镜头音轨策略（`ShotAudioPlan`）的装配，以及「入库时是否去模型音轨」的唯一判定（D-301 / D-302 / D-307）。
 *
 * 数据通道：分镜 `video_desc`（`dialogue[]` / `soundEffects[]`）+ 项目角色资产（名字与 `visualSpec.aliases`）
 * → `planShotAudio` → 本模块的去音轨判定 → `finalizeVideoForIngest` 的 `stripAudio`。
 * 首次入库（`workers.ts:runVideoGeneration`）与恢复入库（`videoRemoteRecovery.ts` 的 `shouldStripAudio`）
 * 都从这里取判定，两条路径不会各算各的。
 * 边界：只读库，不写任何行；对白怎么合成见 `workers.ts:runTtsGeneration`。
 */
import { type MuvkaDb, assets, storyboards, videoTrackStoryboards, videoTracks } from "@muvka/db";
import { VideoDescSchema, readAssetVisualSpec, storyboardDialogueLines } from "@muvka/shared";
import { and, asc, eq } from "drizzle-orm";
import {
  type ShotAudioMode,
  type ShotAudioPlan,
  type ShotAudioRosterEntry,
  planShotAudio,
} from "./shotAudioPlan";
import { dialogueSourceHash } from "./storyboardDialogueAudio";
import type { ShouldStripAudio } from "./videoRemoteRecovery";

/**
 * 各镜头音轨模式是否去掉视频模型自带的音轨。
 *
 * 成片的人声只来自 TTS stem（D-301 总原则）：有台词的镜头由对白 stem 承担；只有音效的镜头，环境声来源
 * 是本地素材库（U5 裁决），不是模型原声；都没有的镜头模型也会编出含糊人声（n=96 / n=170 的乱语），同样不留。
 * 做成按模式的表而不是常量：素材库就位前若要对某种模式保留原声，只改这一处。
 */
export const STRIP_MODEL_AUDIO_BY_MODE: Readonly<Record<ShotAudioMode, boolean>> = {
  tts_driven: true,
  ambient_only: true,
  silent: true,
};

/** 项目角色资产名册：名字加 `visualSpec.aliases`，供说话人解析。 */
export function loadAudioRoster(db: MuvkaDb, projectId: string): ShotAudioRosterEntry[] {
  return db
    .select({ id: assets.id, name: assets.name, structured: assets.structured })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
    .orderBy(asc(assets.createdAt), asc(assets.id))
    .all()
    .map((asset) => {
      const spec = readAssetVisualSpec(asset.structured);
      return {
        assetId: asset.id,
        name: asset.name,
        aliases: spec.status === "available" ? spec.value.aliases : [],
      };
    });
}

/** 一个分镜行的镜头音轨计划；分镜不存在抛错（调用方的目标 id 必须有效）。 */
export function loadStoryboardAudioPlan(
  db: MuvkaDb,
  projectId: string,
  storyboardId: string,
  roster: readonly ShotAudioRosterEntry[] = loadAudioRoster(db, projectId),
): ShotAudioPlan & { dialogueSourceHash: string } {
  const row = db
    .select({ videoDesc: storyboards.videoDesc })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!row) throw new Error(`Storyboard not found: ${storyboardId}`);
  const desc = VideoDescSchema.parse(row.videoDesc);
  const plan = planShotAudio({
    dialogue: storyboardDialogueLines(desc),
    soundEffects: desc.soundEffects,
    roster,
  });
  return { ...plan, dialogueSourceHash: dialogueSourceHash(desc) };
}

/** 轨的成员分镜 id（按轨内顺序）；join 表出现之前建的轨回落到旧的 1:1 关联。 */
export function trackStoryboardIds(db: MuvkaDb, projectId: string, trackId: string): string[] {
  const members = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        eq(videoTrackStoryboards.videoTrackId, trackId),
      ),
    )
    .orderBy(asc(videoTrackStoryboards.order))
    .all()
    .map((member) => member.storyboardId);
  if (members.length > 0) return members;
  const legacy = db
    .select({ storyboardId: videoTracks.storyboardId })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
    .get();
  return legacy?.storyboardId ? [legacy.storyboardId] : [];
}

/** 轨内每个成员分镜的镜头音轨计划，顺序同轨内顺序。 */
export function loadTrackAudioPlans(
  db: MuvkaDb,
  projectId: string,
  trackId: string,
): ShotAudioPlan[] {
  const roster = loadAudioRoster(db, projectId);
  return trackStoryboardIds(db, projectId, trackId).map((storyboardId) =>
    loadStoryboardAudioPlan(db, projectId, storyboardId, roster),
  );
}

/** 整条轨入库时是否去模型音轨：任一成员分镜要去则整轨去；没有成员分镜（无计划可依据）不去。 */
export function trackStripsModelAudio(db: MuvkaDb, projectId: string, trackId: string): boolean {
  return loadTrackAudioPlans(db, projectId, trackId).some(
    (plan) => STRIP_MODEL_AUDIO_BY_MODE[plan.mode],
  );
}

/** 恢复入库用的判定：按候选所属轨装配，与首次入库同源。 */
export function candidateStripsModelAudio(db: MuvkaDb): ShouldStripAudio {
  return (candidate) => trackStripsModelAudio(db, candidate.projectId, candidate.trackId);
}

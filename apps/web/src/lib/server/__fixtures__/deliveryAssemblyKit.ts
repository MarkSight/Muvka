/**
 * 成片装配预检 / 时间线对白身份测试的共用夹具：内存库里一个项目、一集、若干「轨 + 分镜 + 已选视频候选」。
 *
 * 不含 vi.mock；门证据、陈旧判定、探测都由各测试经 `deps` 注入。
 */
import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  deliveryGateRuns,
  deliveryTimelines,
  mediaCandidates,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboards,
  users,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  setDeliveryGateRunStatus,
} from "../dataObjects/deliveryGateCommands";
import type { AssemblyReadinessDeps } from "../deliveryAssemblyReadiness";
import {
  completeDeliveryTimeline,
  markDeliveryTimelineRunning,
  previewDeliveryTimeline,
  startDeliveryTimeline,
} from "../deliveryTimeline";
import { recordMediaCandidate } from "../mediaCandidates";
import { encodeTtsLineFingerprint } from "../shotDialogueTimeline";

const migrationFolder = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

export const KIT_PROJECT_ID = "p";
export const KIT_EPISODE_ID = "ep";

export function makeAssemblyDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({ id: "u", name: "U", passwordHash: "h", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: KIT_PROJECT_ID,
      userId: "u",
      name: "P",
      videoRatio: "9:16",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: KIT_EPISODE_ID,
      projectId: KIT_PROJECT_ID,
      episode: 1,
      name: "ep",
      content: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

/** 加一条轨：分镜 `sb_<n>`、已选视频候选 `vc_<n>`（可选无候选）；`dialogue` 为该镜台词条数。 */
export function addTrack(
  db: MarkArtLandDb,
  n: number,
  options: {
    aspect?: string;
    selected?: boolean;
    dialogueLines?: number;
    audioPath?: string | null;
    shotDurationSec?: number;
  } = {},
) {
  const trackId = `trk_${n}`;
  const storyboardId = `sb_${n}`;
  const candidateId = `vc_${n}`;
  db.insert(storyboards)
    .values({
      id: storyboardId,
      projectId: KIT_PROJECT_ID,
      scriptEpisodeId: KIT_EPISODE_ID,
      episode: 1,
      order: n,
      trackId,
      durationSec: options.shotDurationSec ?? 3,
      audioPath: options.audioPath ?? null,
      videoDesc: {
        dialogue: Array.from({ length: options.dialogueLines ?? 0 }, () => ({
          characterAssetId: "ast",
          line: "台词",
        })),
      },
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  db.insert(videoTracks)
    .values({
      id: trackId,
      projectId: KIT_PROJECT_ID,
      scriptEpisodeId: KIT_EPISODE_ID,
      storyboardId,
      order: n,
      aspectRatio: options.aspect ?? "9:16",
      selectedCandidateId: options.selected === false ? null : candidateId,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  if (options.selected !== false) {
    db.insert(videoCandidates)
      .values({
        id: candidateId,
        trackId,
        projectId: KIT_PROJECT_ID,
        filePath: `storage/videos/${candidateId}.mp4`,
        state: "succeeded",
        durationSec: 3,
        createdAt: 1,
      } as never)
      .run();
  }
  return { trackId, storyboardId, candidateId };
}

/** 给一个分镜写一批逐句 TTS 候选（同一任务）；`endMs` 为各句终点。 */
export function addTtsLines(
  db: MarkArtLandDb,
  storyboardId: string,
  taskId: string,
  endsMs: number[],
  createdAt = 10,
) {
  endsMs.forEach((endMs, index) => {
    db.insert(mediaCandidates)
      .values({
        id: `mc_${taskId}_${index}`,
        projectId: KIT_PROJECT_ID,
        targetKind: "storyboard",
        targetId: storyboardId,
        mediaKind: "audio",
        filePath: `storage/audio/${taskId}_${index}.wav`,
        state: "succeeded",
        inputFingerprint: encodeTtsLineFingerprint({
          taskId,
          lineId: `l${index}`,
          speaker: "林晚",
          text: "台词",
          voiceProfileId: "vp",
          anchorSha256: "sha",
          anchorTranscript: "t",
          model: "m",
          startMs: endMs - 500,
          endMs,
        }),
        selected: false,
        createdAt,
      })
      .run();
  });
}

/** 显式采用某任务的完整预混；逐句检查点本身不会改变当前采用结果。 */
export function selectTtsPremix(
  db: MarkArtLandDb,
  storyboardId: string,
  taskId: string,
  audioPath?: string,
) {
  const selectedPath =
    audioPath ??
    db
      .select({ audioPath: storyboards.audioPath })
      .from(storyboards)
      .where(eq(storyboards.id, storyboardId))
      .get()?.audioPath ??
    `storage/audio/${taskId}_mix.wav`;
  return recordMediaCandidate(db, {
    projectId: KIT_PROJECT_ID,
    targetKind: "storyboard",
    targetId: storyboardId,
    mediaKind: "audio",
    filePath: selectedPath,
    state: "succeeded",
    inputFingerprint: `tts-premix:${taskId}`,
    select: true,
  });
}

const timelineContext = {
  projectId: KIT_PROJECT_ID,
  actor: "system" as const,
  source: "task" as const,
  operationId: "assembly-kit",
};

/** 给一条轨造轨成片 + 通过的门禁 run，并以给定 key 预览一份单轨时间线；返回时间线 id。 */
export function previewTimelineForTrack(
  db: MarkArtLandDb,
  trackId: string,
  timelineKey: string,
  aspectRatio = "9:16",
  locale = "zh-CN",
): string {
  const compositeId = `cmp_${trackId}`;
  db.insert(mediaCandidates)
    .values({
      id: compositeId,
      projectId: KIT_PROJECT_ID,
      targetKind: "video_track",
      targetId: trackId,
      mediaKind: "video_composite",
      filePath: "/virtual/cmp.mp4",
      state: "succeeded",
      selected: true,
      selectedAt: 1,
      createdAt: 1,
    })
    .run();
  const gate = createOrReuseDeliveryGateRun(db, timelineContext, {
    candidateKind: "media_candidate",
    candidateId: compositeId,
    policyVersion: "delivery-v1",
    sourceFingerprint: "source",
  });
  if (!gate.ok) throw new Error(gate.message);
  const evidence = recordDeliveryGateResult(db, timelineContext, gate.value.id, {
    checkSource: "spec",
    checkId: "timeline-ready",
    status: "pass",
    ruleSource: "test",
  });
  if (!evidence.ok) throw new Error(evidence.message);
  const passed = setDeliveryGateRunStatus(db, timelineContext, gate.value.id, "pass");
  if (!passed.ok) throw new Error(passed.message);
  const preview = previewDeliveryTimeline(db, timelineContext, {
    timelineKey,
    aspectRatio,
    locale,
    items: [
      {
        scriptEpisodeId: KIT_EPISODE_ID,
        videoTrackId: trackId,
        selectedCompositeId: compositeId,
        inMs: 0,
        outMs: 1000,
        transition: {},
        audio: {},
        subtitle: {},
        overlay: {},
        gateRunIds: [gate.value.id],
      },
    ],
  });
  if (!preview.ok) throw new Error(preview.message);
  return preview.value.timeline.id;
}

/** 把预览时间线走完 queued → running → succeeded，返回输出候选 id。 */
export function succeedTimeline(db: MarkArtLandDb, timelineId: string): string {
  const outputId = `out_${timelineId}`;
  db.insert(mediaCandidates)
    .values({
      id: outputId,
      projectId: KIT_PROJECT_ID,
      targetKind: "delivery_timeline",
      targetId: timelineId,
      mediaKind: "video_composite",
      filePath: "storage/final/out.mp4",
      state: "succeeded",
      selected: false,
      createdAt: 2,
    })
    .run();
  for (const step of [
    startDeliveryTimeline(db, timelineContext, timelineId, "task_kit"),
    markDeliveryTimelineRunning(db, timelineContext, timelineId, "task_kit"),
    completeDeliveryTimeline(db, timelineContext, timelineId, "task_kit", outputId),
  ]) {
    if (!step.ok) throw new Error(step.message);
  }
  return outputId;
}

/** 预检的替身依赖：源门通过、陈旧判定新鲜、源视频 1080×1920；可按需覆盖。 */
export function fakeReadinessDeps(
  override: Partial<AssemblyReadinessDeps> = {},
): AssemblyReadinessDeps {
  return {
    staleness: () => ({ status: "fresh", snapshotIntegrity: "verified" }),
    gateEvidence: () => ({ status: "pass", stale: false, runId: "run_1", manual: null }),
    probeVideoSize: async () => ({ width: 1080, height: 1920 }),
    ...override,
  };
}

/** 一集已出厂成片：剧集 + 成功的 final 时间线 + 输出候选 + pass 门禁运行（合集成员资格的全部前提）。 */
export function seedDeliveredEpisode(
  db: MarkArtLandDb,
  n: number,
  options: { aspect?: string; locale?: string; draft?: boolean } = {},
) {
  const id = `e${n}`;
  const timelineId = `tl_${id}`;
  const candidateId = `out_${id}`;
  const aspect = options.aspect ?? "9:16";
  const locale = options.locale ?? "zh";
  db.insert(scriptEpisodes)
    .values({
      id,
      projectId: KIT_PROJECT_ID,
      episode: n + 10,
      name: `EP${n}`,
      content: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(mediaCandidates)
    .values({
      id: candidateId,
      projectId: KIT_PROJECT_ID,
      targetKind: "delivery_timeline",
      targetId: timelineId,
      mediaKind: "video_composite",
      filePath: `storage/final/${id}.mp4`,
      state: "succeeded",
      createdAt: 1,
    })
    .run();
  db.insert(deliveryTimelines)
    .values({
      id: timelineId,
      projectId: KIT_PROJECT_ID,
      timelineKey: `ep:${id}:${aspect}:${locale}:${options.draft ? "draft" : "final"}:abc`,
      sourceFingerprint: `fp_${id}`,
      aspectRatio: aspect,
      locale,
      status: "succeeded",
      outputCandidateId: candidateId,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(deliveryGateRuns)
    .values({
      id: `gate_${id}`,
      projectId: KIT_PROJECT_ID,
      candidateKind: "media_candidate",
      candidateId,
      policyVersion: "2",
      sourceFingerprint: `fp_${id}`,
      status: "pass",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return { id, timelineId, candidateId };
}

/** 合集测试库：项目 p 只有 `seedDeliveredEpisode` 造的剧集（去掉预建的 `ep`，避免它被算成缺集）。 */
export function makeCompilationDb(episodeCount = 2) {
  const db = makeAssemblyDb();
  db.delete(scriptEpisodes).where(eq(scriptEpisodes.id, KIT_EPISODE_ID)).run();
  const episodes = Array.from({ length: episodeCount }, (_, index) =>
    seedDeliveredEpisode(db, index + 1),
  );
  return { db, episodes };
}

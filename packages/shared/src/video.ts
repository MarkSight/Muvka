/**
 * 视频轨、轨内候选与关联引用的共享契约：一条成品时间线上的一个槽位，以及它的历次生成结果。
 *
 * 数据模型：`videoTracks` 是槽位本体，`videoCandidates` 是候选（选中一个作为成片）。
 * `videoTrackStoryboards` 是有序「轨由哪些分镜拼成」join，`videoTrackReferences` 是有序
 * 「生成时引用了哪些媒体」join。依赖方向固定为 assets/derivedAssets → storyboards → videoTracks，
 * 轨不反向持有分镜或资产。
 *
 * 边界：本模块只声明形状与枚举，状态迁移、远端结果回收和文件落盘属于服务端 owner
 * （`apps/web/src/lib/server/videoRemoteRecovery.ts`、`mediaCandidates.ts`）。
 *
 * 兼容：`storyboardId`、`referenceAssetIds`、`audioAssetIds` 是旧版 JSON 直连字段，读取时保留
 * fallback，新代码写 join 表；见 `docs/designs/2026-06-21-video-track-reference-display-design.md`。
 */
import { z } from "zod";
import { GenerationState, VideoTrackReferenceKind } from "./enums.js";

/**
 * 候选生成状态：`GenerationState` 之外补四个远端结果回收态。
 *
 * - `remote_pending`：本地提交已超时但远端仍在生成，候选保留，等 recovery 轮询回收；
 * - `abandoned_pending`：用户取消而远端不支持取消，晚到的成功只能作为未选候选保存或忽略；
 * - `expired`：远端任务已过期，不再回收；
 * - `ignored`：轨已删除等情况下远端结果被丢弃。
 *
 * 前两个是 recovery 的扫描输入（处理见 `apps/web/src/lib/server/videoRemoteRecovery.ts`），
 * 因此不得把它们当作失败候选删除。
 */
export const VideoCandidateState = z.enum([
  ...GenerationState.options,
  "remote_pending",
  "abandoned_pending",
  "expired",
  "ignored",
]);
/** 经 `VideoCandidateState` 校验的候选状态；含远端回收态。 */
export type VideoCandidateState = z.infer<typeof VideoCandidateState>;

/** 一条视频轨上的一次生成结果；选中后才进入成片。 */
export const VideoCandidateSchema = z.object({
  id: z.string(),
  trackId: z.string(),
  projectId: z.string(),
  /** 落盘后的媒体引用，Data Root 相对路径；null 表示还没有可用文件（远端结果未回收）。 */
  filePath: z.string().nullable().default(null),
  /** provider 侧的远端任务 ID；提交失败或已清理时为 null，recovery 靠它继续轮询。 */
  remoteJobId: z.string().nullable().default(null),
  state: VideoCandidateState.default("idle"),
  /** 失败或忽略的原因；null 表示没有记录。 */
  errorReason: z.string().nullable().default(null),
  /** 候选时长，单位秒；0 是默认值，表示还没探测出时长。 */
  durationSec: z.number().nonnegative().default(0),
  /** 创建时间，epoch 毫秒。 */
  createdAt: z.number(),
});
/** 经 `VideoCandidateSchema` 校验的候选。 */
export type VideoCandidate = z.infer<typeof VideoCandidateSchema>;

/**
 * 一条视频轨：成品时间线上的一个槽位，保存生成用的提示词与输入、全部候选和用户选中的那一条。
 *
 * 时长、模型和引用状态都可能随重新生成变化；`state` 是轨级状态，候选级状态见 `VideoCandidate`。
 */
export const VideoTrackSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** 持久归属的分集 ID；null 表示尚未绑定分集。 */
  scriptEpisodeId: z.string().nullable().default(null),
  /** 分集内的轨序号，从 0 开始；也是展示顺序，与候选无关。 */
  order: z.number().int().nonnegative(),
  /**
   * Legacy: 旧版单分镜直连，只在新代码的 join 尚未回填时读取。
   * 新代码用有序的 `videoTrackStoryboards`（一条轨可聚合多行分镜）；旧行清理完成后删除。
   */
  storyboardId: z.string().nullable().default(null),
  prompt: z.string().default(""),
  /** Legacy: 旧版资产 ID 列表，仅保留兼容读取；新代码用 `videoTrackReferences`。 */
  referenceAssetIds: z.array(z.string()).default([]),
  /** 首帧来源图，Data Root 相对路径；null 表示没有首帧。 */
  storyboardImagePath: z.string().nullable().default(null),
  /** 尾帧来源图，Data Root 相对路径；null 表示没有尾帧。 */
  lastFrameImagePath: z.string().nullable().default(null),
  /** 生成时长，单位秒；默认 5 秒。 */
  durationSec: z.number().nonnegative().default(5),
  /** 生成用的模型名；null 表示尚未解析出模型。 */
  model: z.string().nullable().default(null),
  /** 选中的候选 ID；null 表示尚未选定成片。 */
  selectedCandidateId: z.string().nullable().default(null),
  state: GenerationState.default("idle"),
  /** 轨级失败原因；null 表示没有失败记录。 */
  failureReason: z.string().nullable().default(null),
  /** Legacy: 旧版音频资产 ID 列表（对白/旁白/BGM），新代码用 `videoTrackReferences` 的 `audio` 角色。 */
  audioAssetIds: z.array(z.string()).default([]),
  /** 创建时间，epoch 毫秒。 */
  createdAt: z.number(),
  /** 最近一次更新时间，epoch 毫秒。 */
  updatedAt: z.number(),
});
/** 经 `VideoTrackSchema` 校验的视频轨。 */
export type VideoTrack = z.infer<typeof VideoTrackSchema>;

/**
 * 轨与分镜的有序关联：同一条轨可把多个分镜行拼成一次视频生成单元，`order` 决定拼接顺序。
 * 同一轨同一分镜只挂一次（`videoTrackStoryboards` 的唯一键），不同轨可以引用同一分镜。
 */
export const VideoTrackStoryboardSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  videoTrackId: z.string(),
  storyboardId: z.string(),
  /** 轨内拼接顺序，从 0 开始；顺序值本身没有唯一约束。 */
  order: z.number().int().nonnegative().default(0),
});
/** 经 `VideoTrackStoryboardSchema` 校验的轨-分镜关联。 */
export type VideoTrackStoryboard = z.infer<typeof VideoTrackStoryboardSchema>;

/**
 * 轨与媒体资产的有序多对多引用，替代 `referenceAssetIds` / `audioAssetIds` 两个 JSON 列表。
 * `role` 说明引用用途，已知取值 `first_frame`、`last_frame`、`reference_image`、`voice`、`bgm`；
 * 生成参数装配按 `order` 顺序取用。
 */
export const VideoTrackReferenceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  videoTrackId: z.string(),
  /** 引用源表的类型，决定 `sourceId` 指向哪张表。 */
  sourceKind: VideoTrackReferenceKind,
  sourceId: z.string(),
  /** 引用用途：`first_frame`、`last_frame`、`reference_image`、`voice`、`bgm` 等。 */
  role: z.string().default("reference_image"),
  /** 引用的取用顺序，从 0 开始。 */
  order: z.number().int().nonnegative().default(0),
});
/** 经 `VideoTrackReferenceSchema` 校验的轨-媒体引用。 */
export type VideoTrackReference = z.infer<typeof VideoTrackReferenceSchema>;

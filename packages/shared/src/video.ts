/**
 * 轨内候选的共享契约：一条成品时间线上的一个槽位，以及它的历次生成结果。
 *
 * 数据模型：`videoCandidates` 是候选（选中一个作为成片）。
 * 依赖方向固定为 assets/derivedAssets → storyboards → videoTracks，
 * 轨不反向持有分镜或资产。
 *
 * 边界：本模块只声明形状与枚举，状态迁移、远端结果回收和文件落盘属于服务端 owner
 * （`apps/web/src/lib/server/videoRemoteRecovery.ts`、`mediaCandidates.ts`）。
 */
import { z } from "zod";
import { GenerationState } from "./enums.js";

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

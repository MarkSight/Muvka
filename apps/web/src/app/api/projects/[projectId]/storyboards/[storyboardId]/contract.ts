/**
 * 单行分镜编辑的请求契约（`PATCH storyboards/[storyboardId]` 的 body）。
 *
 * 语义：这是「在当前集合里改这一行」的路径，与整表重刷相对；字段全部可选，未给的保持原值。
 * `videoDescription` 与视频描述类子字段合并进既有的 `videoDesc` JSON，不碰兄弟键，也不清空未提到的键。
 * 兼容：`associateAssetsIds` 是旧拼写，路由层把它规范化成 `associatedAssetsIds` 后再交给写入 owner。
 */
import { CameraMovement, ShotSize, SoundEffectSchema } from "@markartland/shared";
import { z } from "zod";

/**
 * 单行分镜补丁；每个字段独立可选，校验失败由使用方按 400 处理。
 */
export const PatchBody = z.object({
  /** 分镜的图片提示词；改它会由写入 owner 把 `promptStatus` 重置为 `unauthored`。 */
  visualPrompt: z.string().optional(),
  /** 视频描述文本，落进 `videoDesc.visual`。 */
  videoDescription: z.string().optional(),
  /** 镜头时长，单位秒；正数，没有上限校验。 */
  durationSec: z.number().positive().optional(),
  /** 场号，从 1 起；不传时新建分镜会用同集最后一行的场号。 */
  sceneNo: z.number().int().nonnegative().optional(),
  /** 镜序，从 0 起；同集内自增，展示时才加一。 */
  order: z.number().int().nonnegative().optional(),
  /** 字幕文本，台词 TTS 读的就是它。 */
  subtitle: z.string().optional(),
  /** 所属视频轨 id；`null` 表示不属于任何轨，缺省表示不改动。 */
  trackId: z.string().nullable().optional(),
  /** 景别，取值见 `packages/shared` 的 `ShotSize`。 */
  shotSize: ShotSize.optional(),
  /** 运镜方式，取值见 `packages/shared` 的 `CameraMovement`。 */
  cameraMovement: CameraMovement.optional(),
  /** 运镜强度三档；非法值由写入 owner 拒绝，不静默降级。 */
  cameraIntensity: z.enum(["low", "medium", "high"]).optional(),
  /** 画面内运动区域，最多 5 个；取值域与 `MotionRegionSchema` 一致。 */
  motionRegions: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().default(""),
        anchor: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
        horizontal: z.number().int().min(-100).max(100).multipleOf(50).default(0),
        vertical: z.number().int().min(-100).max(100).multipleOf(50).default(0),
        proximity: z.number().int().min(-100).max(100).multipleOf(50).default(0),
      }),
    )
    .max(5)
    .optional(),
  /** 场景描述，落进 `videoDesc.scene`。 */
  scene: z.string().optional(),
  /** 角色动作描述，落进 `videoDesc.characterAction`。 */
  characterAction: z.string().optional(),
  /** 情绪描述，落进 `videoDesc.emotion`。 */
  emotion: z.string().optional(),
  /** 音效列表，整体替换 `videoDesc.soundEffects`。 */
  soundEffects: z.array(SoundEffectSchema).optional(),
  /** 对白行，整体替换 `videoDesc.dialogue`。 */
  dialogue: z
    .array(
      z.object({
        /** 说话角色的资产 id；`null` 表示还没绑定角色资产。 */
        characterAssetId: z.string().nullable().default(null),
        /** 说话人展示名，仅用于 UI，不参与音色解析。 */
        speaker: z.string().default(""),
        line: z.string(),
        /** 行类型，默认普通对白；取值域未在此收窄。 */
        kind: z.string().default("dialogue"),
      }),
    )
    .optional(),
  /** @deprecated 改用 {@link associatedAssetsIds}；旧拼写的调用方迁完后删除。 */
  associateAssetsIds: z.array(z.string()).optional(),
  /** 整体重写该行的有序关联资产 id；给了就全量替换，不给不动。 */
  associatedAssetsIds: z.array(z.string()).optional(),
  /** 阻挡布局，由 `applyStoryboardEdit` 按 `StoryboardBlockingSchema` 整份校验（fail-closed）。 */
  blocking: z.unknown().optional(),
});

/**
 * 分镜空间走位的确定性投影：把一条分镜的舞台调度翻译成中文提示词片段，并处理走位与运镜字段的冲突。
 *
 * 数据通道：`storyboards.blocking`（制作页走位编辑器写入）→ 本模块 → `promptGeneration` 的
 * `resolveObjectPrompt` 作为「空间走位」依赖节点拼进分镜提示词；制作页另在展示层直接调
 * {@link mergeCameraDirectives} 渲染冲突提示。
 * 边界：纯函数，不调模型、不读库、不改输入；文案里出现的角色名由调用方通过 `resolveAssetLabel` 解析。
 * 不变量：
 *   1. `{}`（没有走位数据）投影成空串，保证提示词与依赖指纹在引入走位功能前后逐字节一致（A-D1）；
 *   2. 同样输入必得同样输出；`endPose` 非空且运镜为 `static` 时只报冲突、不改写 `cameraMovement`。
 * 单位：舞台坐标 `x`/`y`、`heightM` 为米（原点在舞台中心），`facingDeg` 为度。
 */
import type { BlockingCamera, CameraMovement, StoryboardBlocking } from "@markartland/shared";

/** 运镜强度档位；与 `CameraMovement` 一起决定提示词里的运镜描述。 */
export type CameraIntensity = "low" | "medium" | "high";

/** 运镜枚举 → 提示词用的中文运镜名；用 `Record<CameraMovement, string>` 保证新增枚举值时这里漏译会编译失败。 */
const CAMERA_MOVEMENT_LABELS: Record<CameraMovement, string> = {
  static: "静止",
  pan_left: "左摇",
  pan_right: "右摇",
  tilt_up: "上仰",
  tilt_down: "下俯",
  push_in: "推进",
  pull_out: "拉远",
  tracking: "跟拍",
  handheld: "手持",
  crane: "升降",
  orbit: "环绕",
  zoom_in: "变焦推近",
  zoom_out: "变焦拉远",
};

/** 运镜强度档位 → 提示词用的中文强度词；`Record<CameraIntensity, string>` 同样保证枚举漏译会编译失败。 */
const CAMERA_INTENSITY_LABELS: Record<CameraIntensity, string> = {
  low: "轻微",
  medium: "中等",
  high: "强烈",
};

/** 机位描述：舞台坐标、离地高度（米）与水平朝向（度）。 */
function describePose(pose: { x: number; y: number; heightM: number; facingDeg: number }): string {
  return `(${pose.x}, ${pose.y})，距地 ${pose.heightM} 米，朝向 ${pose.facingDeg}°`;
}

/** 走位与运镜字段合并后的机位描述；`conflict` 为 true 时调用方要在界面上提示冲突。 */
export interface CameraMergeResult {
  text: string;
  /** true 表示走位声明的终点姿态被忽略（A-D6）；制作页据此显示冲突提示。 */
  conflict: boolean;
}

/**
 * A-D5/A-D6：把走位的机位姿态与运镜合并成一句描述。不改输入，也不改写
 * `cameraMovement`/`cameraIntensity`；冲突（A-D6）只回报给调用方，不在这里静默覆盖。
 *
 * 分支：没声明终点姿态 → 固定机位；运镜为 `static` 却声明了终点姿态 → 以运镜为准、
 * 忽略终点并置 `conflict`；其余情况机位与运镜并存，先位置后运镜。
 */
export function mergeCameraDirectives(
  camera: BlockingCamera,
  cameraMovement: CameraMovement,
  cameraIntensity: CameraIntensity,
): CameraMergeResult {
  const startPos = describePose(camera);
  const movementLabel = CAMERA_MOVEMENT_LABELS[cameraMovement];
  const intensityLabel = CAMERA_INTENSITY_LABELS[cameraIntensity];

  if (!camera.endPose) {
    return {
      text: `机位固定于 ${startPos}，运镜：${movementLabel}（强度：${intensityLabel}）。`,
      conflict: false,
    };
  }

  if (cameraMovement === "static") {
    // A-D6：运镜字段优先，走位声明的终点姿态只标记不应用，避免两个来源互相覆盖。
    return {
      text: `机位固定于 ${startPos}（走位声明的机位移动终点因运镜为静止已被忽略）。`,
      conflict: true,
    };
  }

  // A-D5：位置与运镜并存，先写起止位置再写运镜方式。
  const endPos = describePose(camera.endPose);
  return {
    text: `机位从 ${startPos} 移动至 ${endPos}，配合${movementLabel}运镜（强度：${intensityLabel}）。`,
    conflict: false,
  };
}

/** 走位投影的选项。 */
export interface BlockingProjectionOptions {
  /** 把角色的资产解析成当前显示名；返回 undefined（资产已删或未绑定）时降级用 `actor.label`（D-007）。 */
  resolveAssetLabel?: (assetId: string) => string | undefined;
}

/**
 * A-2：把一条分镜的空间走位投影成结构化中文提示词片段，纯函数、不调模型。
 * `{}`（没有走位数据）投影成 `""`，因此不会改变既有提示词（A-D1）。
 */
export function projectBlockingToPromptText(
  blocking: StoryboardBlocking,
  cameraMovement: CameraMovement,
  cameraIntensity: CameraIntensity,
  options: BlockingProjectionOptions = {},
): string {
  if (!("version" in blocking)) return ""; // A-D1：空对象表示没有走位数据

  const lines: string[] = [`场地尺寸 ${blocking.stage.widthM}×${blocking.stage.depthM} 米。`];

  if (blocking.actors.length > 0) {
    const actorLines = blocking.actors.map((actor) => {
      // 优先用资产当前名，解析不到（未绑定资产或资产已删）时退回标记里存的文字名。
      const displayLabel =
        (actor.assetId ? options.resolveAssetLabel?.(actor.assetId) : undefined) ?? actor.label;
      return `${displayLabel}位于 (${actor.x}, ${actor.y})，朝向 ${actor.facingDeg}°`;
    });
    lines.push(`角色位置：${actorLines.join("；")}。`);
  }

  lines.push(mergeCameraDirectives(blocking.camera, cameraMovement, cameraIntensity).text);

  return lines.join("\n");
}

import type { BlockingCamera, CameraMovement, StoryboardBlocking } from "@markartland/shared";

export type CameraIntensity = "low" | "medium" | "high";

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

const CAMERA_INTENSITY_LABELS: Record<CameraIntensity, string> = {
  low: "轻微",
  medium: "中等",
  high: "强烈",
};

function describePose(pose: { x: number; y: number; heightM: number; facingDeg: number }): string {
  return `(${pose.x}, ${pose.y})，距地 ${pose.heightM} 米，朝向 ${pose.facingDeg}°`;
}

export interface CameraMergeResult {
  text: string;
  /** true when the blocking's declared end pose was ignored (A-D6) */
  conflict: boolean;
}

/**
 * A-D5/A-D6: merge the blocking's camera pose/motion with the existing
 * `cameraMovement`/`cameraIntensity` fields. Never mutates its inputs and
 * never rewrites `cameraMovement`/`cameraIntensity` — a conflict (A-D6) is
 * only reported back to the caller, not silently resolved by overwriting.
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
    // A-D6: cameraMovement wins; the blocking's end pose is ignored, not applied.
    return {
      text: `机位固定于 ${startPos}（走位声明的机位移动终点因运镜为静止已被忽略）。`,
      conflict: true,
    };
  }

  // A-D5: position and movement coexist — position first, movement second.
  const endPos = describePose(camera.endPose);
  return {
    text: `机位从 ${startPos} 移动至 ${endPos}，配合${movementLabel}运镜（强度：${intensityLabel}）。`,
    conflict: false,
  };
}

export interface BlockingProjectionOptions {
  /** Resolve an actor's asset to its current display label; undefined = degrade to actor.label (D-007). */
  resolveAssetLabel?: (assetId: string) => string | undefined;
}

/**
 * A-2: pure, deterministic projection of a shot's spatial blocking into a
 * structured Chinese prompt fragment. Never calls a model. `{}` (no
 * blocking) projects to `""` so it never changes an existing prompt (A-D1).
 */
export function projectBlockingToPromptText(
  blocking: StoryboardBlocking,
  cameraMovement: CameraMovement,
  cameraIntensity: CameraIntensity,
  options: BlockingProjectionOptions = {},
): string {
  if (!("version" in blocking)) return ""; // A-D1: {} — no blocking data

  const lines: string[] = [`场地尺寸 ${blocking.stage.widthM}×${blocking.stage.depthM} 米。`];

  if (blocking.actors.length > 0) {
    const actorLines = blocking.actors.map((actor) => {
      const displayLabel =
        (actor.assetId ? options.resolveAssetLabel?.(actor.assetId) : undefined) ?? actor.label;
      return `${displayLabel}位于 (${actor.x}, ${actor.y})，朝向 ${actor.facingDeg}°`;
    });
    lines.push(`角色位置：${actorLines.join("；")}。`);
  }

  lines.push(mergeCameraDirectives(blocking.camera, cameraMovement, cameraIntensity).text);

  return lines.join("\n");
}

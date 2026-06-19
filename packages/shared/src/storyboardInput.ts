import type { VideoDesc } from "./storyboard.js";

export interface NormalizedStoryboardInput {
  sceneNo: number;
  order: number;
  durationSec: number;
  trackId: string | null;
  visualPrompt: string;
  videoDesc: Partial<VideoDesc>;
  subtitle: string;
}

export function normalizeStoryboardInput(
  row: Record<string, unknown>,
  fallbackOrder: number,
): NormalizedStoryboardInput {
  const shot = stringValue(row.shot ?? row.shotNo ?? row.number);
  const parsedShot = parseShot(shot);
  const sceneText = stringValue(row.scene ?? row.sceneName ?? row.location);
  const action = stringValue(row.action ?? row.characterAction);
  const subtitle = stringValue(row.subtitle ?? row.dialogue ?? row.line);
  const existingVideoDesc =
    row.videoDesc && typeof row.videoDesc === "object" && !Array.isArray(row.videoDesc)
      ? (row.videoDesc as Partial<VideoDesc>)
      : {};
  const visual =
    textValue(row.visualPrompt) ||
    textValue(row.prompt) ||
    textValue(row.videoDescription) ||
    textValue(row.videoDesc) ||
    textValue(row.action);

  return {
    sceneNo: numberValue(row.sceneNo) ?? parsedShot.sceneNo ?? parseSceneNo(sceneText) ?? 0,
    order: numberValue(row.order) ?? parsedShot.order ?? fallbackOrder,
    durationSec: numberValue(row.durationSec ?? row.duration) ?? 3,
    trackId: row.trackId !== undefined && row.trackId !== null ? String(row.trackId) : null,
    visualPrompt: visual,
    videoDesc: {
      ...existingVideoDesc,
      visual: stringValue(existingVideoDesc.visual) || visual,
      scene: stringValue(existingVideoDesc.scene) || sceneText,
      shotSize: normalizeShotSize(row.shotSize ?? row.shotType) ?? existingVideoDesc.shotSize,
      cameraMovement:
        normalizeCameraMovement(row.cameraMovement ?? row.camera) ??
        existingVideoDesc.cameraMovement,
      characterAction: stringValue(existingVideoDesc.characterAction) || action,
      dialogue:
        Array.isArray(existingVideoDesc.dialogue) && existingVideoDesc.dialogue.length > 0
          ? existingVideoDesc.dialogue
          : parseDialogue(subtitle),
    },
    subtitle,
  };
}

function stringValue(value: unknown): string {
  return typeof value === "string"
    ? value.trim()
    : value === undefined || value === null
      ? ""
      : String(value);
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value === undefined || value === null) return "";
  if (typeof value !== "object" || Array.isArray(value)) return String(value).trim();
  const record = value as Record<string, unknown>;
  return (
    stringValue(record.visual) ||
    stringValue(record.visualPrompt) ||
    stringValue(record.prompt) ||
    stringValue(record.videoDescription) ||
    stringValue(record.characterAction) ||
    stringValue(record.action)
  );
}

function numberValue(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function parseShot(value: string): { sceneNo?: number; order?: number } {
  const match = value.match(/S\s*(\d+)\s*[-_.]\s*(\d+)/i);
  if (!match?.[1]) return {};
  const sceneNo = Number.parseInt(match[1], 10);
  const order = match[2] ? Number.parseInt(match[2], 10) - 1 : undefined;
  return {
    sceneNo: Number.isFinite(sceneNo) ? sceneNo : undefined,
    order: order !== undefined && Number.isFinite(order) && order >= 0 ? order : undefined,
  };
}

function parseSceneNo(value: string): number | undefined {
  const match = value.match(/Sc\s*(\d+)/i) ?? value.match(/场\s*(\d+)/);
  if (!match?.[1]) return undefined;
  const sceneNo = Number.parseInt(match[1], 10);
  return Number.isFinite(sceneNo) ? sceneNo : undefined;
}

function parseDialogue(value: string): VideoDesc["dialogue"] {
  if (!value) return [];
  const normalized = value.replace(/^台词[:：]\s*/, "");
  const match = normalized.match(/^([^：:（(]+)(?:（[^）]*）|\([^)]*\))?[:：]\s*(.+)$/);
  if (!match?.[2])
    return [{ characterAssetId: null, speaker: "", line: normalized, kind: "dialogue" }];
  return [
    {
      characterAssetId: null,
      speaker: match[1]?.trim() ?? "",
      line: match[2].trim(),
      kind: "dialogue",
    },
  ];
}

function normalizeShotSize(value: unknown): VideoDesc["shotSize"] | undefined {
  const text = stringValue(value).toLowerCase();
  if (!text) return undefined;
  // Order matters: 大特写 contains 特写, 中近 contains 近, etc.
  if (text.includes("大特写") || text.includes("特大") || text.includes("extreme close"))
    return "extreme_close_up";
  if (text.includes("中近") || text.includes("medium close")) return "medium_close";
  if (text.includes("特写") || text.includes("close")) return "close_up";
  if (text.includes("近景")) return "close_up";
  if (text.includes("中景") || text.includes("medium")) return "medium";
  if (text.includes("全景") || text.includes("full")) return "full";
  if (text.includes("远景") || text.includes("大远") || text.includes("extreme wide"))
    return "extreme_wide";
  if (text.includes("远") || text.includes("wide")) return "wide";
  return undefined;
}

function normalizeCameraMovement(value: unknown): VideoDesc["cameraMovement"] | undefined {
  const text = stringValue(value).toLowerCase();
  if (!text) return undefined;
  // Tilt is a kind of 摇, so check it before the generic 摇 → pan fallback.
  if (text.includes("上摇") || text.includes("tilt up")) return "tilt_up";
  if (text.includes("下摇") || text.includes("tilt down")) return "tilt_down";
  if (text.includes("推") || text.includes("push") || text.includes("zoom in")) return "push_in";
  if (text.includes("拉") || text.includes("pull") || text.includes("zoom out")) return "pull_out";
  if (text.includes("手持") || text.includes("handheld")) return "handheld";
  if (text.includes("跟") || text.includes("track")) return "tracking";
  if (text.includes("摇") || text.includes("pan")) return "pan_right";
  // 静止 / 静 / 固定 / 定镜 → no camera movement.
  if (
    text.includes("静") ||
    text.includes("固定") ||
    text.includes("定") ||
    text.includes("static")
  )
    return "static";
  return undefined;
}

/** 把历史表格字段和松散工具输入归一为分镜写入管线使用的形状。 */
import type { VideoDesc } from "./storyboard.js";

/** 归一化后的基础镜头字段；`durationSec` 单位为秒，`trackId: null` 表示未分轨。 */
export interface NormalizedStoryboardInput {
  /** 场次编号，从 0 开始；解析不到时为 0。 */
  sceneNo: number;
  /** 镜头顺序，从 0 开始；解析不到时用调用方给的 `fallbackOrder`。 */
  order: number;
  durationSec: number;
  trackId: string | null;
  /** 关键帧提示词；由多个旧字段名回退得到。 */
  visualPrompt: string;
  /** 只保证归一化会写的字段；其余字段沿用输入里已有的 `videoDesc`。 */
  videoDesc: Partial<VideoDesc>;
  subtitle: string;
}

/**
 * 分镜时长归一为 0.1 秒：生成端按「总时长 ÷ 镜数」会写出 5.166666666666667 这类浮点秒数，
 * 落库前统一四舍五入到一位小数，既去掉无意义的尾数，也保留分镜规划需要的亚秒精度。
 * 非正数保持原值（下游轨道按 5 秒兜底），缺省值仍由调用方给。
 */
export function roundStoryboardDurationSec(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return value;
  return Math.max(0.1, Math.round(value * 10) / 10);
}

/**
 * 合并显式字段、旧别名和既有 `videoDesc`；已有结构化值优先保留。
 *
 * `fallbackOrder` 是工具输入没有顺序信息时用的序号（通常是调用方分配的追加位置）。
 * 本函数是宽松归一，不校验 schema：未识别的枚举文本保持 `undefined`，由调用方或
 * `videoDesc` 里的旧值兜底。
 */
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
    // 缺省 3 秒，与 `StoryboardSchema.durationSec` 的默认值一致；浮点秒数（模型均分/换算）先取到 0.1 秒。
    durationSec: roundStoryboardDurationSec(numberValue(row.durationSec ?? row.duration) ?? 3),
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

/** 将输入转成去空白字符串；nullish 输入归为空串。 */
function stringValue(value: unknown): string {
  return typeof value === "string"
    ? value.trim()
    : value === undefined || value === null
      ? ""
      : String(value);
}

/** 从字符串或常见描述对象中取第一项可用的视觉文本。 */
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

/** 接受有限数值或可转数值的输入，无法解析时留给调用方使用回退值。 */
function numberValue(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** 从 S场次-镜号格式提取场次与零起始镜头序号。 */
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

/** 从场景名称中的 Sc 或中文「场」标记读取场次。 */
function parseSceneNo(value: string): number | undefined {
  const match = value.match(/Sc\s*(\d+)/i) ?? value.match(/场\s*(\d+)/);
  if (!match?.[1]) return undefined;
  const sceneNo = Number.parseInt(match[1], 10);
  return Number.isFinite(sceneNo) ? sceneNo : undefined;
}

/** 将单行字幕解析为对话；无法识别说话人时保留整行作为台词。 */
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

/** 将中英文景别别名映射到规范枚举；更具体的描述必须先匹配。 */
function normalizeShotSize(value: unknown): VideoDesc["shotSize"] | undefined {
  const text = stringValue(value).toLowerCase();
  if (!text) return undefined;
  // 先匹配更具体的景别，避免「大特写」「中近景」被较短关键词截走。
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

/** 将中英文运镜描述映射到规范枚举；未识别时不覆盖已有结构化值。 */
function normalizeCameraMovement(value: unknown): VideoDesc["cameraMovement"] | undefined {
  const text = stringValue(value).toLowerCase();
  if (!text) return undefined;
  // 上下摇属于倾斜运镜，必须先于「摇」的平移回退匹配。
  if (text.includes("上摇") || text.includes("tilt up")) return "tilt_up";
  if (text.includes("下摇") || text.includes("tilt down")) return "tilt_down";
  if (text.includes("推") || text.includes("push") || text.includes("zoom in")) return "push_in";
  if (text.includes("拉") || text.includes("pull") || text.includes("zoom out")) return "pull_out";
  if (text.includes("手持") || text.includes("handheld")) return "handheld";
  if (text.includes("跟") || text.includes("track")) return "tracking";
  if (text.includes("摇") || text.includes("pan")) return "pan_right";
  // 静止、固定机位等描述统一映射为无运镜。
  if (
    text.includes("静") ||
    text.includes("固定") ||
    text.includes("定") ||
    text.includes("static")
  )
    return "static";
  return undefined;
}

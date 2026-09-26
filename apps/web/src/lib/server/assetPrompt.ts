/**
 * 资产提示词的确定性结构校验与兜底编译器：判断一段文本够不够「设定图」，不够就按类型补齐结构骨架。
 *
 * 数据通道：`promptGeneration.ts::resolveObjectPrompt` 生成资产提示词后调本模块改写/校验；
 * `promptInjectionPolicy.ts::structuredAssetPrompt` 在图片派发前再跑一次同样的校验；
 * 三视图身位提示词供一键派生（`assetCommands.ts`）与按需素材规划（`productionMaterialPlanner.ts`）使用。
 * 边界：资产的提示词撰写（LLM 润色与风格小节注入）委托 `prompt_generation` 任务，归口
 *   `promptGeneration.ts::resolveObjectPrompt`；本文件不得持有撰写用模板、不调 LLM。这里保留的固定
 *   字符串只是结构契约本身——`compileAssetImagePrompt` 是结构判不合格时的兜底包装，不是第二套模板。
 * 不变量：
 *   1. 本模块所有函数都是纯函数、不读库，同样输入必得同样输出；
 *   2. `promptLooksPolished` 是「结构是否成立」的判据，不是质量判据；`sheet: false` 的按需单图路径
 *      只要求文本非空（见下）；
 *   3. 派发前的第二次校验是深防：标准服务异步写 `assets.prompt`，与图片任务之间没有顺序保证。
 */
import type { ArtManualAssetType } from "./styleManual";

/** 三视图的三个身位名；值直接进提示词，改字面量等于改派生行的名称与提示词。 */
export const THREE_VIEW_POSE_NAMES = ["正面全身", "半身近景", "战斗姿态"] as const;
export type ThreeViewPoseName = (typeof THREE_VIEW_POSE_NAMES)[number];

/**
 * 把角色三视图参考图收敛成单个身位的确定性提示词，不调模型。
 *
 * 首句限定只取一个身位，随后重申身份/发型/服装/材质/配色不变，并明确禁止并排多身位与设定表——
 * 这三句是防止模型把参考图里的整张三视图原样复述的必要约束。`source` 为空时不追加空行。
 */
export function buildThreeViewPosePrompt(source: string, pose: ThreeViewPoseName): string {
  const description = source.trim();
  return [
    `从三视图参考图中只取一个身位：${pose}。`,
    "保持同一角色身份、脸部特征、发型、服装、材质与配色。",
    "画面只出现一个角色，不得出现并排多身位、三视图或角色设定表。",
    description,
  ]
    .filter(Boolean)
    .join(" ");
}

/** 能套用美术设定图的资产类型收窄；`clip`、`audio` 等返回 false（走各自的提示词分支）。 */
export function isArtManualAssetType(type: string): type is ArtManualAssetType {
  return type === "character" || type === "scene" || type === "prop";
}

/** 判断文本是否已含转身/多视角设定图结构（中英文关键词都认）。 */
function looksLikeTurnaround(prompt: string): boolean {
  return /character design sheet|turnaround|multi-?view|\b(?:three|four)\s+views?\b|front view|side view|back view|三视图|四视图|多视图/i.test(
    prompt,
  );
}

/** 判断文本是否像「道具设定图」结构；`四宫格`/`2x2` 是道具表在提示词里的常见写法。 */
function looksLikePropSheet(prompt: string): boolean {
  return /道具设定图|prop design sheet|object design sheet|pure still life|纯道具静物|front view|side view|back view|detail closeup|四宫格|2×2|2x2/i.test(
    prompt,
  );
}

/** 判断文本是否像「场景概念图」结构；命中 `no characters`/`严禁出现任何人物` 也算，场景图必须无人物。 */
function looksLikeSceneConcept(prompt: string): boolean {
  return /场景主视图|场景概念图|scene concept|single (?:view|image)|hero shot|representative angle|前\/中\/后景|前中后景|no characters|严禁出现任何人物/i.test(
    prompt,
  );
}

/**
 * 结构判据：这段文本是否满足该资产类型要求的画面结构。
 *
 * `requireSheet` 默认 true（设定图结构必需）；F-01 的按需单图路径显式传 false，此时 `character`/`prop`
 * 只要求文本非空——需求驱动的一次生成不需要多视角设定图。`scene` 与未知类型不受该开关影响。
 */
export function promptLooksPolished(
  type: string,
  prompt: string,
  options: { requireSheet?: boolean } = {},
): boolean {
  // F-01：设定图结构只对明确要设定图的调用方强制；按需单图（生产规划的默认路径）传 requireSheet: false。
  const requireSheet = options.requireSheet ?? true;
  if (!requireSheet && (type === "character" || type === "prop")) {
    return prompt.trim().length > 0;
  }
  if (type === "character") return looksLikeTurnaround(prompt);
  if (type === "prop") return looksLikePropSheet(prompt);
  if (type === "scene") return looksLikeSceneConcept(prompt);
  return true;
}

/**
 * 确定性编译可复用的资产提示词，不再调一次 LLM：把 `source` 原文嵌进该类型必需的画面结构里。
 * `sheet: true`（历史默认）产出多视角设定图；按需规划传 `sheet: false`，只要一张能用的单图。
 * 每次都补一条「图中不要有任何文字」——各类型的骨架里都有这一条，不要以为可以省。
 */
export function compileAssetImagePrompt(
  type: string,
  source: string,
  options: { sheet?: boolean } = {},
): string {
  const sheet = options.sheet ?? true;
  const cleaned = source.trim();
  if (type === "character") {
    if (!sheet) {
      return [
        "single character illustration, one pose, full body head to toe",
        cleaned,
        "consistent face, hair, outfit and proportions",
        "neutral clean background, soft cinematic lighting",
        "no text, no labels, no subtitles, no watermark, no UI",
        "图中不要有任何文字",
      ]
        .filter(Boolean)
        .join(", ");
    }
    return [
      "character design sheet, character turnaround",
      cleaned,
      "16:9 canvas",
      "portrait close-up + front view + side view + back view in one image",
      "full body head to toe, complete head and feet, consistent face, hair, outfit and proportions",
      "neutral clean background, soft cinematic lighting",
      "no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  if (type === "prop") {
    if (!sheet) {
      return [
        "product still life, isolated single object",
        cleaned,
        "clear silhouette, material, color and scale cues, neutral clean background",
        "no characters, no hands, no text, no labels, no subtitles, no watermark, no UI",
        "图中不要有任何文字",
      ]
        .filter(Boolean)
        .join(", ");
    }
    return [
      "prop design sheet, object design sheet, isolated pure still life",
      cleaned,
      "16:9 canvas",
      "2x2 layout: hero view, front view, side/back view, detail close-up",
      "clear silhouette, material, color and scale cues, neutral clean background",
      "no characters, no hands, no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  if (type === "scene") {
    return [
      "scene concept art, environment key visual, single representative wide view",
      cleaned,
      "16:9 canvas",
      "foreground midground background depth, architecture and atmosphere clearly shown",
      "cinematic lighting, coherent color palette",
      "no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  return cleaned;
}

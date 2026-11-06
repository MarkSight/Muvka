/**
 * 视角与光影的确定性投影：把 `ViewAngleSpec` / `LightingSpec` 翻成提示词片段，不调模型、不读库。
 *
 * 数据通道：资产衍生视角（`view_spec`）与场景光影基准经提示词清单节点进入分镜 / 衍生提示词（中文，
 * `zh`），精修的光影重生成直接拼进发给图像模型的提示词（`en`）。
 * 不变量：同参数同文本；`LightingSpec.preset` 只是标签，不参与投影，同字段不同预设文本相同；
 * 词表放在宿主代码而不经 Skill，因为 Skill 文本可被模型改写，确定性只能由本模块保证。
 * 方位角正值为主体右侧、负值为主体左侧，投影时左右镜像取词。
 */
import type { LightingSpec, ViewAngleSpec } from "@muvka/shared";

type Lang = "en" | "zh";
type Phrase = Record<Lang, string>;

/** 0～180 度的方位词；`{side}` 在 en 里换成 right / left，在 zh 里换成 右 / 左。 */
const AZIMUTH_PHRASES: Record<number, Phrase> = {
  0: { en: "front view", zh: "正面" },
  15: { en: "front view, turned slightly toward the subject's {side}", zh: "正面略偏主体{side}侧" },
  30: {
    en: "slight three-quarter view from the subject's {side}",
    zh: "主体{side}前小角度侧",
  },
  45: {
    en: "three-quarter view from the subject's {side}",
    zh: "主体{side}前四分之三侧",
  },
  60: {
    en: "wide three-quarter view from the subject's {side}",
    zh: "主体{side}前大角度侧",
  },
  75: { en: "nearly a full {side} profile", zh: "接近主体{side}侧面" },
  90: { en: "full {side} side profile view", zh: "主体{side}侧面" },
  105: { en: "{side} profile turning away from the camera", zh: "主体{side}后小角度侧" },
  120: {
    en: "rear three-quarter view from the subject's {side}",
    zh: "主体{side}后四分之三侧",
  },
  135: {
    en: "deep rear three-quarter view from the subject's {side}",
    zh: "主体{side}后大角度侧",
  },
  150: { en: "back view, turned slightly toward the subject's {side}", zh: "背面略偏主体{side}侧" },
  165: {
    en: "almost straight back view, offset toward the subject's {side}",
    zh: "接近背面，偏主体{side}侧",
  },
  180: { en: "back view", zh: "背面" },
};

/** 俯仰词；正值俯拍、负值仰拍。 */
const ELEVATION_PHRASES: Record<number, Phrase> = {
  [-60]: { en: "extreme low angle looking up", zh: "极端仰拍" },
  [-45]: { en: "steep low angle", zh: "大角度仰拍" },
  [-30]: { en: "low angle", zh: "仰拍" },
  [-15]: { en: "slightly low angle", zh: "轻微仰拍" },
  0: { en: "eye-level", zh: "平视" },
  15: { en: "slightly high angle", zh: "轻微俯拍" },
  30: { en: "high angle", zh: "俯拍" },
  45: { en: "steep high angle", zh: "大角度俯拍" },
  60: { en: "near top-down bird's-eye angle", zh: "接近垂直俯拍" },
};

const SHOT_SIZE_PHRASES: Record<ViewAngleSpec["shotSize"], Phrase> = {
  extreme_close_up: { en: "extreme close-up", zh: "特写（极近）" },
  close_up: { en: "close-up", zh: "近景特写" },
  medium: { en: "medium shot", zh: "中景" },
  full: { en: "full-body shot", zh: "全身景" },
  wide: { en: "wide shot", zh: "远景" },
};

const KEY_DIRECTION_PHRASES: Record<LightingSpec["key"]["direction"], Phrase> = {
  front: { en: "the front", zh: "正前方" },
  front_left: { en: "the front left", zh: "左前方" },
  left: { en: "the left", zh: "左侧" },
  back_left: { en: "the back left", zh: "左后方" },
  back: { en: "behind the subject", zh: "主体背后" },
  back_right: { en: "the back right", zh: "右后方" },
  right: { en: "the right", zh: "右侧" },
  front_right: { en: "the front right", zh: "右前方" },
  top: { en: "directly above", zh: "正上方" },
};

const KEY_HEIGHT_PHRASES: Record<LightingSpec["key"]["height"], Phrase> = {
  low: { en: "low", zh: "低位" },
  eye: { en: "eye-level", zh: "平视高度" },
  high: { en: "high", zh: "高位" },
};

const KEY_QUALITY_PHRASES: Record<LightingSpec["key"]["quality"], Phrase> = {
  soft: { en: "soft", zh: "柔光" },
  medium: { en: "medium-hard", zh: "中等硬度" },
  hard: { en: "hard", zh: "硬光" },
};

const RIM_SIDE_PHRASES: Record<"left" | "right" | "both", Phrase> = {
  left: { en: "the left", zh: "左侧" },
  right: { en: "the right", zh: "右侧" },
  both: { en: "both sides", zh: "两侧" },
};

const RIM_STRENGTH_PHRASES: Record<"subtle" | "strong", Phrase> = {
  subtle: { en: "subtle", zh: "轻微" },
  strong: { en: "strong", zh: "强烈" },
};

const CONTRAST_PHRASES: Record<LightingSpec["contrast"], Phrase> = {
  low: { en: "low", zh: "低" },
  medium: { en: "medium", zh: "中等" },
  high: { en: "high", zh: "高" },
};

/** 色温 → 色调描述，提示词里同时写数值与冷暖词，模型对冷暖词更敏感。 */
function colorTempPhrase(kelvin: LightingSpec["colorTempK"], lang: Lang): string {
  const warm = kelvin <= 3200;
  const neutral = kelvin > 3200 && kelvin <= 5600;
  if (lang === "en") {
    const tone = warm ? "warm" : neutral ? "neutral" : "cool";
    return `${tone} ${kelvin}K color temperature`;
  }
  const tone = warm ? "暖色" : neutral ? "中性" : "冷色";
  return `${tone}色温 ${kelvin}K`;
}

/** 按方位角取词；负值把 `{side}` 换成左侧，正值换成右侧。 */
function azimuthPhrase(azimuthDeg: number, lang: Lang): string {
  const phrase = AZIMUTH_PHRASES[Math.abs(azimuthDeg)];
  if (!phrase) throw new Error(`azimuth_not_supported: ${azimuthDeg}`);
  const rightSide = azimuthDeg >= 0;
  const side = lang === "en" ? (rightSide ? "right" : "left") : rightSide ? "右" : "左";
  return phrase[lang].replace("{side}", side);
}

/**
 * 视角投影：方位、俯仰、景别、焦距，字段顺序固定。
 * 输出例（en）：`Camera view: front view; eye-level; medium shot; 50mm lens.`
 */
export function projectViewAngleToPromptText(spec: ViewAngleSpec, lang: Lang): string {
  const elevation = ELEVATION_PHRASES[spec.elevationDeg];
  if (!elevation) throw new Error(`elevation_not_supported: ${spec.elevationDeg}`);
  const parts = [
    azimuthPhrase(spec.azimuthDeg, lang),
    elevation[lang],
    SHOT_SIZE_PHRASES[spec.shotSize][lang],
    lang === "en" ? `${spec.lensMm}mm lens` : `${spec.lensMm}mm 镜头`,
  ];
  return lang === "en" ? `Camera view: ${parts.join("; ")}.` : `镜头视角：${parts.join("；")}。`;
}

/**
 * 光影投影：主光（方向 / 高度 / 软硬）、轮廓光（可选）、色温、对比度，字段顺序固定，`preset` 不参与。
 */
export function projectLightingToPromptText(spec: LightingSpec, lang: Lang): string {
  const { key, rim } = spec;
  if (lang === "en") {
    const parts = [
      `${KEY_QUALITY_PHRASES[key.quality].en} key light from ${KEY_DIRECTION_PHRASES[key.direction].en}, ${KEY_HEIGHT_PHRASES[key.height].en} position`,
    ];
    if (rim) {
      parts.push(
        `${RIM_STRENGTH_PHRASES[rim.strength].en} rim light on ${RIM_SIDE_PHRASES[rim.side].en}`,
      );
    }
    parts.push(colorTempPhrase(spec.colorTempK, "en"));
    parts.push(`${CONTRAST_PHRASES[spec.contrast].en} contrast`);
    return `${parts.join("; ")}.`;
  }
  const parts = [
    `${KEY_QUALITY_PHRASES[key.quality].zh}主光来自${KEY_DIRECTION_PHRASES[key.direction].zh}，${KEY_HEIGHT_PHRASES[key.height].zh}`,
  ];
  if (rim) {
    parts.push(
      `${RIM_STRENGTH_PHRASES[rim.strength].zh}轮廓光，位于${RIM_SIDE_PHRASES[rim.side].zh}`,
    );
  }
  parts.push(colorTempPhrase(spec.colorTempK, "zh"));
  parts.push(`${CONTRAST_PHRASES[spec.contrast].zh}对比度`);
  return `${parts.join("；")}。`;
}

/**
 * 音效排布与配乐情绪表（D-415 / D-419）。
 *
 * 音效类别词表只有一份：`storyboard.ts` 的 `SOUND_EFFECT_CATEGORIES`，分镜直接写结构化类别，
 * 这里只补每个类别的排布方式，用 `Record` 保证词表增删时编译期同步，不另存第二份词表。
 * 情绪桶与天气关键词服务于仍是自由文本的 `emotion` / `weather`，属自评口径（种子来自 183 条审计片段），
 * 覆盖不到的写法靠补关键词收敛；日文 / 英文词条没有真实样本佐证。
 * 日文关键词避免使用会与中文常用字撞车的单字。
 */
import { SOUND_EFFECT_CATEGORIES, type SoundEffectCategory } from "./storyboard.js";

export type SoundLayer = "ambient" | "sfx" | "music";

/** 排布方式：`bed` 铺满整个场景，`loop` 铺满整镜，`one_shot` 在镜内按点触发。 */
export type SoundRepeat = "bed" | "loop" | "one_shot";

export type SoundCategoryId = Exclude<SoundEffectCategory, "other">;

export interface SoundCategoryDef {
  id: SoundCategoryId;
  layer: "ambient" | "sfx";
  repeat: SoundRepeat;
}

const REPEAT_BY_CATEGORY: Record<SoundCategoryId, SoundRepeat> = {
  "amb.room_tone": "bed",
  "amb.construction_piling": "bed",
  "amb.fan_hum": "bed",
  "amb.hvac_aircon": "bed",
  "amb.fluorescent_hum": "bed",
  "amb.city_traffic": "bed",
  "amb.rain_thunder": "bed",
  "amb.wind": "bed",
  "amb.elevator": "bed",
  "amb.car_interior": "bed",
  "amb.crowd_press": "bed",
  "sfx.phone_ui": "one_shot",
  "sfx.keyboard_mouse": "loop",
  "sfx.footsteps": "one_shot",
  "sfx.paper": "one_shot",
  "sfx.door": "one_shot",
  "sfx.chair_furniture": "one_shot",
  "sfx.pen_marker": "one_shot",
  "sfx.cup_bottle": "one_shot",
  "sfx.cloth_zip": "one_shot",
  "sfx.body_breath": "one_shot",
};

export const SOUND_CATEGORIES: readonly SoundCategoryDef[] = SOUND_EFFECT_CATEGORIES.filter(
  (c): c is SoundCategoryId => c !== "other",
).map((id) => ({
  id,
  layer: id.startsWith("amb.") ? "ambient" : "sfx",
  repeat: REPEAT_BY_CATEGORY[id],
}));

const CATEGORY_BY_ID: ReadonlyMap<string, SoundCategoryDef> = new Map(
  SOUND_CATEGORIES.map((c) => [c.id, c]),
);

/** `other` 与未知值返回 undefined，调用方据此报 `sfx_unmapped`。 */
export function getSoundCategory(id: string): SoundCategoryDef | undefined {
  return CATEGORY_BY_ID.get(id);
}

/** 整条描述只写这些词时视为「静」：映射为最低档房间底噪，而不是数字静音。 */
export const SOUND_SILENCE_TEXTS: readonly string[] = [
  "静",
  "寂静",
  "安静",
  "静默",
  "无",
  "无声",
  "一片寂静",
  "死寂",
];

/** 天气文字补环境床用的关键词（`continuityState.weather` 是自由文本）。 */
export const SOUND_WEATHER_KEYWORDS: ReadonlyArray<{
  category: "amb.rain_thunder" | "amb.wind";
  keywords: readonly string[];
}> = [
  { category: "amb.rain_thunder", keywords: ["雨", "雷", "rain", "thunder", "storm"] },
  { category: "amb.wind", keywords: ["风", "wind", "gust", "breeze"] },
];

/** 配乐情绪桶；`hook_sting` 不由情绪文字归入，只在集末镜头使用。 */
export const MUSIC_BUCKET_IDS = [
  "music.tension_low",
  "music.suspense",
  "music.cold_calm",
  "music.resolve",
  "music.release",
  "music.hook_sting",
] as const;
export type MusicBucketId = (typeof MUSIC_BUCKET_IDS)[number];

export interface MusicMoodDef {
  id: Exclude<MusicBucketId, "music.hook_sting">;
  keywords: { zh: readonly string[]; en: readonly string[]; ja: readonly string[] };
}

/** 数组顺序即优先级：一段情绪文字命中多个桶时取靠前者。 */
export const MUSIC_MOODS: readonly MusicMoodDef[] = [
  {
    id: "music.suspense",
    keywords: {
      zh: [
        "紧张",
        "紧迫",
        "危险",
        "悬",
        "警觉",
        "戒备",
        "不安",
        "惊",
        "慌",
        "焦",
        "疑",
        "忐忑",
        "惶",
        "急迫",
        "危机",
        "惊疑",
        "恐惧",
        "威胁",
        "试探",
        "窥",
        "仓促",
        "错愕",
        "急切",
        "失稳",
        "失控",
        "陷阱",
      ],
      en: ["tense", "suspense", "urgent", "danger", "anxious", "alert"],
      ja: ["緊張", "危険", "不安", "警戒"],
    },
  },
  {
    id: "music.tension_low",
    keywords: {
      zh: [
        "压迫",
        "压抑",
        "对峙",
        "沉重",
        "凝重",
        "低沉",
        "窒息",
        "沉默",
        "冷峻",
        "阴沉",
        "紧绷",
        "僵",
        "绝望",
        "失魂",
        "落魄",
        "空茫",
        "空旷",
        "失落",
        "沉郁",
        "痛",
        "崩溃",
        "愤",
        "冷压",
        "冷硬",
        "高压",
        "疏离",
        "囚禁",
        "怨毒",
        "疲惫",
        "愧疚",
        "阴郁",
        "孤立",
        "坍塌",
        "困兽",
        "反噬",
        "驱逐",
      ],
      en: ["oppressive", "heavy", "standoff", "gloomy", "somber"],
      ja: ["重苦しい", "圧迫", "対峙"],
    },
  },
  {
    id: "music.cold_calm",
    keywords: {
      zh: [
        "冷静",
        "克制",
        "秩序",
        "平静",
        "淡然",
        "理性",
        "从容",
        "镇定",
        "专注",
        "审视",
        "冷淡",
        "漠然",
        "平稳",
        "沉稳",
        "笃定",
        "冷",
        "清醒",
        "确认",
        "利落",
      ],
      en: ["calm", "composed", "restrained", "cold"],
      ja: ["冷静", "落ち着", "抑制"],
    },
  },
  {
    id: "music.resolve",
    keywords: {
      zh: [
        "决断",
        "反击",
        "锁定",
        "坚定",
        "果断",
        "决绝",
        "笃",
        "强硬",
        "锋利",
        "犀利",
        "自信",
        "掌控",
        "凌厉",
        "底气",
        "霸气",
        "胜",
        "决意",
        "决裂",
        "最后通牒",
        "宣判",
        "握回",
        "收回手中",
        "重生",
        "收束",
      ],
      en: ["resolute", "decisive", "counterattack", "determined"],
      ja: ["決断", "反撃", "決意"],
    },
  },
  {
    id: "music.release",
    keywords: {
      zh: [
        "信任",
        "落定",
        "告别",
        "释然",
        "温暖",
        "欣慰",
        "放松",
        "宽慰",
        "平和",
        "安心",
        "希望",
        "感动",
        "轻松",
        "松而不散",
        "接住",
        "松动",
      ],
      en: ["relieved", "warm", "trust", "farewell", "hopeful"],
      ja: ["安堵", "温かい", "信頼"],
    },
  },
];

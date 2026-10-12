/**
 * 分镜结构化音效 → 混音 cue 清单（D-415）：给每条音效补上层与排布方式，并报告词表外与库里缺货的情况。
 *
 * 纯函数：不读库、不调用 LLM；类别词表来自 `@markartland/shared` 的 `SOUND_EFFECT_CATEGORIES`，
 * 分镜写 `other` 即「词表未覆盖」，在这里报 `sfx_unmapped`，由人补词表而不是运行时猜。
 */
import {
  SOUND_SILENCE_TEXTS,
  SOUND_WEATHER_KEYWORDS,
  type SoundCategoryDef,
  type SoundLayer,
  type SoundRepeat,
  getSoundCategory,
} from "@markartland/shared";

/** 分镜里一条音效，形状同 `SoundEffect`；`atSec` 是镜内触发秒数。 */
export interface SoundEffectInput {
  text: string;
  category: string;
  atSec?: number | null;
}

export type SoundCueSource = "explicit" | "silence" | "weather";

export interface SoundCue {
  text: string;
  category: string;
  layer: Exclude<SoundLayer, "music">;
  repeat: SoundRepeat;
  /** `lowest` 只用于「静」：最低档房间底噪，不是数字静音。 */
  level: "default" | "lowest";
  atSec: number | null;
  source: SoundCueSource;
}

export type SoundCueWarning =
  | { code: "sfx_unmapped"; text: string }
  | { code: "sfx_missing"; text: string; category: string };

export interface ResolveSoundCuesInput {
  effects: readonly SoundEffectInput[];
  /** 分镜连续性里的天气文字；雨 / 风会补一张环境床。 */
  weather?: string | null;
  /** 库里有 `passed` 条目的类别；缺省表示不检查库存。 */
  availableCategories?: ReadonlySet<string> | null;
}

export interface ResolveSoundCuesResult {
  cues: SoundCue[];
  warnings: SoundCueWarning[];
}

const ROOM_TONE = "amb.room_tone";

function makeCue(
  def: SoundCategoryDef,
  text: string,
  atSec: number | null,
  source: SoundCueSource,
  level: SoundCue["level"] = "default",
): SoundCue {
  return { text, category: def.id, layer: def.layer, repeat: def.repeat, level, atSec, source };
}

export function resolveSoundCues(input: ResolveSoundCuesInput): ResolveSoundCuesResult {
  const cues: SoundCue[] = [];
  const warnings: SoundCueWarning[] = [];

  for (const effect of input.effects) {
    const text = effect.text.trim();
    if (!text) continue;
    const def = getSoundCategory(effect.category);
    if (!def) {
      warnings.push({ code: "sfx_unmapped", text });
      continue;
    }
    const silent = def.id === ROOM_TONE && SOUND_SILENCE_TEXTS.includes(text);
    cues.push(
      makeCue(
        def,
        text,
        effect.atSec ?? null,
        silent ? "silence" : "explicit",
        silent ? "lowest" : "default",
      ),
    );
  }

  const weather = input.weather?.trim().toLowerCase();
  if (weather) {
    for (const { category, keywords } of SOUND_WEATHER_KEYWORDS) {
      const def = getSoundCategory(category);
      if (!def || cues.some((c) => c.category === category)) continue;
      if (keywords.some((k) => weather.includes(k.toLowerCase()))) {
        cues.push(makeCue(def, input.weather?.trim() ?? "", null, "weather"));
      }
    }
  }

  const available = input.availableCategories;
  if (available) {
    for (const cue of cues) {
      if (!available.has(cue.category)) {
        warnings.push({ code: "sfx_missing", text: cue.text, category: cue.category });
      }
    }
  }
  return { cues, warnings };
}

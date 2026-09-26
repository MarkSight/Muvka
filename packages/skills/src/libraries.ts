/**
 * 内置导演风格与题材策略的种子数据，应用启动预热时写进 `director_styles` 与
 * `genre_strategies` 两张表，之后由项目侧读写（agent 的库读取工具、风格手册）。
 *
 * 入库按 `id` 做 `onConflictDoNothing`：这里改文案只影响新库，已有行不会被覆盖，
 * 要让老库拿到新文案得另走数据迁移。`projectId: null` 表示内置条目，项目私有
 * 风格/策略是同表里 projectId 非空的行。导演风格的 `promptFragment` 会被
 * `styleManual` 取出拼进图像与视频提示词，不是只做展示的说明文字。
 */

import type { DirectorStyle, GenreStrategy } from "@markartland/shared";

/** 内置导演风格库；入库时机见文件头。 */
export const BUILTIN_DIRECTOR_STYLES: DirectorStyle[] = [
  {
    id: "style_anime_2d_classic",
    name: "Classic 2D Anime",
    projectId: null,
    artStyle: "1990s cel-shaded 2D anime, clean ink lines, painted backgrounds",
    cameraLanguage: "Mostly static frames with dramatic push-ins on emotional beats",
    colorRules: "Saturated primaries for action, muted pastels for quiet scenes",
    lineArt: "Bold uniform outlines, hatching for shadow",
    storyboardDensity: "14-18 shots per minute",
    lighting: "Flat key light with stylized rim light at dusk/night",
    pacing: "Fast cuts in conflict, long holds on reaction faces",
    performanceRules: "Exaggerated expressions, held poses on punchlines",
    promptFragment:
      "1990s cel anime style, bold clean line art, painted background, vivid flat colors",
  },
  {
    id: "style_guofeng_ink",
    name: "Eastern Ink Fantasy",
    projectId: null,
    artStyle: "Chinese ink-wash fantasy, flowing robes, misty landscapes",
    cameraLanguage: "Slow lateral tracking, crane reveals of vast scenery",
    colorRules: "Ink blacks and paper whites with one accent color per scene",
    lineArt: "Brush-stroke lines of varying weight",
    storyboardDensity: "10-14 shots per minute",
    lighting: "Soft diffuse light, god rays through mist",
    pacing: "Measured build-ups, explosive wuxia bursts",
    performanceRules: "Restrained faces, emotion carried by posture and wind",
    promptFragment:
      "Chinese ink-wash fantasy style, brush line art, misty atmosphere, single accent color",
  },
  {
    id: "style_3d_cinematic",
    name: "3D Cinematic Render",
    projectId: null,
    artStyle: "Stylized 3D render, cinematic depth of field, filmic grain",
    cameraLanguage: "Handheld energy in action, dolly moves in dialogue",
    colorRules: "Teal-orange grade, skin tones protected",
    lineArt: "No outlines; form defined by lighting",
    storyboardDensity: "12-16 shots per minute",
    lighting: "Three-point cinematic lighting, motivated practicals",
    pacing: "Continuous coverage, match-on-action cuts",
    performanceRules: "Naturalistic micro-expressions, motion-capture realism",
    promptFragment:
      "stylized 3D cinematic render, depth of field, teal-orange grade, filmic lighting",
  },
  {
    id: "style_realistic_urban",
    name: "Realistic Urban Drama",
    projectId: null,
    artStyle: "Photorealistic urban contemporary, natural skin and fabric",
    cameraLanguage: "Static two-shots, slow push-ins on confrontation",
    colorRules: "Neutral grade, warm interiors, cool exteriors",
    lineArt: "None",
    storyboardDensity: "10-14 shots per minute",
    lighting: "Natural window light, practical lamps at night",
    pacing: "Dialogue-driven, beat pauses before reveals",
    performanceRules: "Subtle realistic acting, eyes carry subtext",
    promptFragment:
      "photorealistic contemporary urban scene, natural lighting, neutral cinematic grade",
  },
];

/** 内置题材策略库；`genre` 是匹配用的题材键，`displayName` 是界面名。 */
export const BUILTIN_GENRE_STRATEGIES: GenreStrategy[] = [
  {
    id: "genre_xianxia",
    genre: "xianxia",
    displayName: "Xianxia / Cultivation Fantasy",
    adaptationStrategy:
      "Front-load the power system in one scene; compress training arcs into montage beats; keep face-slap payoffs at episode ends; cut sect politics that don't touch the protagonist.",
    narrativePacing:
      "One power-tier advance every 3-5 episodes; betrayal → humiliation → breakthrough → payoff loop.",
    hookPatterns:
      "Hidden master reveal, suppressed cultivation unleashed, treasure recognition by enemy.",
    audienceNotes: "Viewers expect clear tier ladders and immediate revenge payoffs.",
  },
  {
    id: "genre_urban",
    genre: "urban",
    displayName: "Urban Drama",
    adaptationStrategy:
      "Anchor on one career/wealth/identity secret; convert internal monologue into confrontation scenes; merge office side characters aggressively.",
    narrativePacing: "Status reversal every 2-3 episodes; public humiliation → hidden-card reveal.",
    hookPatterns:
      "Identity reveal interrupted, contract trap, rich-relative call at the low point.",
    audienceNotes: "Grounded settings; payoffs must feel socially plausible.",
  },
  {
    id: "genre_sweet_romance",
    genre: "sweet_romance",
    displayName: "Sweet Romance",
    adaptationStrategy:
      "Keep both leads in ≥80% of scenes; convert slow-burn chapters into forced-proximity set pieces; cut love rivals to one each.",
    narrativePacing:
      "Sugar beat every episode; misunderstanding arcs resolve within 3 episodes, never longer.",
    hookPatterns: "Accidental intimacy, jealousy flare, overheard confession cut at the door.",
    audienceNotes: "Tone stays light; conflict must never make the leads genuinely cruel.",
  },
  {
    id: "genre_mystery",
    genre: "mystery",
    displayName: "Mystery / Suspense",
    adaptationStrategy:
      "Restructure around one case per 6-10 episodes; plant every clue on-screen; move the mid-book twist to the first paywall point.",
    narrativePacing: "A new question every episode; answer one, open two.",
    hookPatterns: "Body found at the wrong place, alibi collapses, the helper is implicated.",
    audienceNotes: "Fair-play clues; viewers replay episodes, so visuals must not cheat.",
  },
  {
    id: "genre_horror",
    genre: "horror",
    displayName: "Horror / Supernatural",
    adaptationStrategy:
      "Compress lore dumps into found-footage or flashback shots; one rule-based entity, rules shown early and never broken.",
    narrativePacing:
      "Dread build → false relief → spike, every episode; daylight scenes ration safety.",
    hookPatterns:
      "Rule violated unknowingly, the safe person is already gone, mirror/photo discrepancy.",
    audienceNotes: "Atmosphere over gore; sound design carries half the fear.",
  },
  {
    id: "genre_scifi",
    genre: "scifi",
    displayName: "Science Fiction",
    adaptationStrategy:
      "Pick one speculative premise and cut secondary tech; visualize exposition as demonstrations, not dialogue; keep stakes personal.",
    narrativePacing:
      "Premise consequence escalates every 2 episodes; reveal mechanics before they decide the plot.",
    hookPatterns:
      "Countdown established, the tech works on the wrong person, signal from the impossible source.",
    audienceNotes: "Internal consistency beats spectacle on short-form budgets.",
  },
  {
    id: "genre_historical",
    genre: "historical",
    displayName: "Historical Drama",
    adaptationStrategy:
      "Center one court/family conflict; collapse historical timelines around the protagonist; keep titles and etiquette consistent via worldbuilding entries.",
    narrativePacing:
      "Scheme → counter-scheme cycles of 3-4 episodes; banquet/ceremony set pieces as act ends.",
    hookPatterns: "Poisoned cup swap, edict reversal, hidden bloodline token.",
    audienceNotes: "Costume/prop continuity is heavily scrutinized — lean on derived assets.",
  },
  {
    id: "genre_comedy",
    genre: "comedy",
    displayName: "Comedy",
    adaptationStrategy:
      "Convert narration jokes into visual gags; give every supporting character one running bit; cut subplots that don't feed the central misunderstanding.",
    narrativePacing: "Setup-punch within every scene; a chaos peak every 2 episodes.",
    hookPatterns:
      "Lie about to be exposed, identity swap doubles down, the worst possible arrival.",
    audienceNotes: "Timing lives in the edit — storyboard density higher than other genres.",
  },
  {
    id: "genre_coming_of_age",
    genre: "coming_of_age",
    displayName: "Coming of Age",
    adaptationStrategy:
      "Anchor on one season/exam/competition; externalize inner growth into rival and mentor scenes; keep the friend group ≤4.",
    narrativePacing:
      "Small win → setback → choice, every 3 episodes; finale pays off the episode-1 promise.",
    hookPatterns:
      "Results posted, the rival's secret kindness, the mentor's past mirrors the lead.",
    audienceNotes: "Nostalgia textures (era props, school details) drive shareability.",
  },
];

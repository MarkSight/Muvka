export const PROJECT_GENRE_OPTIONS = [
  "comedy_humor",
  "coming_of_age",
  "family_warmth",
  "historical_epic",
  "horror_supernatural",
  "hot_blooded_action",
  "mystery_thriller",
  "psychological_drama",
  "scifi_post_apocalypse",
  "sweet_romance_novel",
  "urban_workplace_drama",
  "xianxia_fantasy",
] as const;

export const PROJECT_ART_STYLE_OPTIONS = [
  "2d_90s_japanese_anime",
  "2d_chinese_guofeng",
  "2d_flat_design",
  "2d_mature_urban_romance",
  "3d_anime_render",
  "3d_chinese_traditional",
  "3d_clay_stopmotion",
  "3d_guofeng_cyber",
  "realpeople_ancient_chinese",
  "realpeople_modern_city",
  "realpeople_urban_modern",
] as const;

export const VIDEO_RATIO_OPTIONS = ["9:16", "16:9", "1:1", "4:3", "3:4"] as const;
export const RESOLUTION_OPTIONS = ["1080p", "720p", "480p"] as const;
export const DEFAULT_VIDEO_RATIO = "9:16";
export const DEFAULT_RESOLUTION = "720p";
export const ASSET_SHEET_ASPECTS = {
  character: "16:9",
  prop: "16:9",
  scene: "16:9",
} as const;

export type ProjectGenre = (typeof PROJECT_GENRE_OPTIONS)[number];
export type ProjectArtStyle = (typeof PROJECT_ART_STYLE_OPTIONS)[number];

/**
 * The three art-style families every option belongs to. Generation targets in
 * the same family are interchangeable (at a quality discount); across families
 * they are not — a real-people workflow can't serve a 2D-anime project. Derived
 * from the option id prefix so it covers all current and future style ids
 * without a hand-maintained table.
 */
export const STYLE_FAMILIES = ["2d", "3d", "realpeople"] as const;
export type StyleFamily = (typeof STYLE_FAMILIES)[number];

export function artStyleFamily(style: string): StyleFamily | null {
  const head = style.split("_")[0] ?? "";
  return (STYLE_FAMILIES as readonly string[]).includes(head) ? (head as StyleFamily) : null;
}

export type VideoRatio = (typeof VIDEO_RATIO_OPTIONS)[number];
export type ResolutionTier = (typeof RESOLUTION_OPTIONS)[number];

export function normalizeResolution(value: string | null | undefined): ResolutionTier {
  if (value === "1080p" || value === "720p" || value === "480p") return value;
  if (value === "high") return "1080p";
  return DEFAULT_RESOLUTION;
}

/**
 * Generation and preview canvas for all visual asset images. Prompts can still
 * describe multi-view sheets, but the media request and UI frame stay on a
 * provider-safe 16:9 canvas.
 */
export function assetSheetAspectForType(type: string | null | undefined): string {
  if (type === "character") return ASSET_SHEET_ASPECTS.character;
  if (type === "prop") return ASSET_SHEET_ASPECTS.prop;
  return ASSET_SHEET_ASPECTS.scene;
}

export function calculateVideoDimensions(
  ratio: string | null | undefined,
  resolution: string | null | undefined,
): { width: number; height: number } {
  const parts = (ratio ?? DEFAULT_VIDEO_RATIO).split(":").map(Number);
  const rawWidth = parts[0] ?? 9;
  const rawHeight = parts[1] ?? 16;
  const ratioWidth = rawWidth > 0 ? rawWidth : 9;
  const ratioHeight = rawHeight > 0 ? rawHeight : 16;
  const base = Number.parseInt(normalizeResolution(resolution), 10);

  if (ratioWidth >= ratioHeight) {
    return { width: Math.round((base * ratioWidth) / ratioHeight), height: base };
  }
  return { width: base, height: Math.round((base * ratioHeight) / ratioWidth) };
}

export type EditableProjectPatch = {
  name?: string;
  intro?: string;
  defaultTextModel?: string | null;
  defaultImageModel?: string | null;
  defaultVideoModel?: string | null;
  defaultTtsModel?: string | null;
};

export function pickEditableProjectPatch(input: Record<string, unknown>): EditableProjectPatch {
  const patch: EditableProjectPatch = {};
  if (typeof input.name === "string") patch.name = input.name;
  if (typeof input.intro === "string") patch.intro = input.intro;
  if (typeof input.defaultTextModel === "string" || input.defaultTextModel === null) {
    patch.defaultTextModel = input.defaultTextModel;
  }
  if (typeof input.defaultImageModel === "string" || input.defaultImageModel === null) {
    patch.defaultImageModel = input.defaultImageModel;
  }
  if (typeof input.defaultVideoModel === "string" || input.defaultVideoModel === null) {
    patch.defaultVideoModel = input.defaultVideoModel;
  }
  if (typeof input.defaultTtsModel === "string" || input.defaultTtsModel === null) {
    patch.defaultTtsModel = input.defaultTtsModel;
  }
  return patch;
}

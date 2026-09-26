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

export const VIDEO_RATIO_OPTIONS = ["9:16", "16:9", "1:1", "3:4", "4:3"] as const;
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

/**
 * Short-edge pixel count for a resolution token. Beyond the project tiers
 * (480p/720p/1080p) this understands the tokens the generation capability
 * profiles actually declare — `768P` (MiniMax H3), `1K`/`1.5K`/`2K`/`4K`
 * (the 即梦 K ladder: 1.5K→1080, 2K→1440, 4K→2160) and explicit `WxH` sizes —
 * so a chosen resolution is never silently collapsed onto the 720p default.
 * Unknown tokens keep the historical normalizeResolution fallback.
 */
export function resolutionShortEdge(resolution: string | null | undefined): number {
  const token = (resolution ?? "").trim();
  const progressive = /^(\d{3,4})p$/i.exec(token);
  if (progressive) return Number.parseInt(progressive[1] ?? "", 10);
  const kilo = /^(\d+(?:\.\d+)?)k$/i.exec(token);
  if (kilo) {
    const shortEdge = { "1": 1024, "1.5": 1080, "2": 1440, "4": 2160 }[kilo[1] ?? ""];
    if (shortEdge !== undefined) return shortEdge;
  }
  const explicit = /^(\d{2,5})x(\d{2,5})$/i.exec(token);
  if (explicit) {
    return Math.min(Number.parseInt(explicit[1] ?? "", 10), Number.parseInt(explicit[2] ?? "", 10));
  }
  return Number.parseInt(normalizeResolution(resolution), 10);
}

export function calculateVideoDimensions(
  ratio: string | null | undefined,
  resolution: string | null | undefined,
  multipleOf?: number,
): { width: number; height: number } {
  const parts = (ratio ?? DEFAULT_VIDEO_RATIO).split(":").map(Number);
  const rawWidth = parts[0] ?? 9;
  const rawHeight = parts[1] ?? 16;
  const ratioWidth = rawWidth > 0 ? rawWidth : 9;
  const ratioHeight = rawHeight > 0 ? rawHeight : 16;
  const base = resolutionShortEdge(resolution);
  const dimensionMultiple =
    Number.isFinite(multipleOf) && (multipleOf ?? 0) > 0 ? Math.floor(multipleOf ?? 0) : 0;
  const snap = (value: number) =>
    dimensionMultiple > 0
      ? Math.max(dimensionMultiple, Math.floor(value / dimensionMultiple) * dimensionMultiple)
      : value;

  if (ratioWidth >= ratioHeight) {
    return {
      width: snap(Math.round((base * ratioWidth) / ratioHeight)),
      height: snap(base),
    };
  }
  return {
    width: snap(base),
    height: snap(Math.round((base * ratioHeight) / ratioWidth)),
  };
}

export type EditableProjectPatch = {
  name?: string;
  intro?: string;
};

export function pickEditableProjectPatch(input: Record<string, unknown>): EditableProjectPatch {
  const patch: EditableProjectPatch = {};
  if (typeof input.name === "string") patch.name = input.name;
  if (typeof input.intro === "string") patch.intro = input.intro;
  return patch;
}

/**
 * 项目创建和媒体尺寸计算共用的题材、画风、画幅与清晰度选项。
 */

/** 项目创建和项目 schema 共用的可选题材值。 */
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

/** 可持久化的项目画风选项；前缀同时标识其制作媒介家族。 */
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

/** 项目级视频画幅的有限选项集。 */
export const VIDEO_RATIO_OPTIONS = ["9:16", "16:9", "1:1", "3:4", "4:3"] as const;
/** 项目设置页支持的清晰度档位。 */
export const RESOLUTION_OPTIONS = ["1080p", "720p", "480p"] as const;
/** 新项目默认竖屏画幅。 */
export const DEFAULT_VIDEO_RATIO = "9:16";
/** 新项目默认清晰度；未知旧值也回落到此档。 */
export const DEFAULT_RESOLUTION = "720p";
/** 角色、道具、场景素材表统一使用横向画布，提示词细节不改变请求画幅。 */
export const ASSET_SHEET_ASPECTS = {
  character: "16:9",
  prop: "16:9",
  scene: "16:9",
} as const;

/** 项目题材选项的字面量联合类型。 */
export type ProjectGenre = (typeof PROJECT_GENRE_OPTIONS)[number];
/** 项目画风选项的字面量联合类型。 */
export type ProjectArtStyle = (typeof PROJECT_ART_STYLE_OPTIONS)[number];

/**
 * 画风选项所属的三类制作媒介。由选项 id 前缀推导，避免新增画风时漏维护映射；跨家族目标不能互换。
 */
export const STYLE_FAMILIES = ["2d", "3d", "realpeople"] as const;
/** 画风选项所属的制作媒介家族。 */
export type StyleFamily = (typeof STYLE_FAMILIES)[number];

/** 从画风 id 前缀识别媒介家族；未知或旧格式返回 null。 */
export function artStyleFamily(style: string): StyleFamily | null {
  const head = style.split("_")[0] ?? "";
  return (STYLE_FAMILIES as readonly string[]).includes(head) ? (head as StyleFamily) : null;
}

/** 视频画幅的有限联合类型。 */
export type VideoRatio = (typeof VIDEO_RATIO_OPTIONS)[number];
/** 项目设置中可选的清晰度档位。 */
export type ResolutionTier = (typeof RESOLUTION_OPTIONS)[number];

/** 将历史别名归一化到项目档位；不认识的值使用 720p 默认值。 */
export function normalizeResolution(value: string | null | undefined): ResolutionTier {
  if (value === "1080p" || value === "720p" || value === "480p") return value;
  if (value === "high") return "1080p";
  return DEFAULT_RESOLUTION;
}

/**
 * 返回素材类型对应的生成与预览画布画幅；未知类型按场景处理。多视图细节写在提示词中，请求和界面画布固定为 provider 可用的 16:9。
 */
export function assetSheetAspectForType(type: string | null | undefined): string {
  if (type === "character") return ASSET_SHEET_ASPECTS.character;
  if (type === "prop") return ASSET_SHEET_ASPECTS.prop;
  return ASSET_SHEET_ASPECTS.scene;
}

/**
 * 将能力档位解析为像素短边。除项目档位外，也识别 profile 声明的 `768P`、`1K`/`2K`/`4K` 和 `宽x高`；未知值沿用 720p 回退。
 */
export function resolutionShortEdge(resolution: string | null | undefined): number {
  const token = (resolution ?? "").trim();
  const progressive = /^(\d{3,4})p$/i.exec(token);
  if (progressive) return Number.parseInt(progressive[1] ?? "", 10);
  // 1K/1.5K/2K/4K 折算成 1024/1080/1440/2160 短边；2K 的下游是升到 1440p 短边（见 `creationHdUpscale`）。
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

/**
 * 按画幅与短边像素数计算视频尺寸，返回宽高单位为 px。长边按比例四舍五入；画幅无效时采用默认竖屏，multipleOf 为正时两边向下对齐且至少保留一个倍数。
 */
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

/** 项目设置页允许直接修改的字段白名单。 */
export type EditableProjectPatch = {
  name?: string;
  intro?: string;
};

/** 从任意请求对象中只摘取字符串类型的可编辑字段，忽略其他字段。 */
export function pickEditableProjectPatch(input: Record<string, unknown>): EditableProjectPatch {
  const patch: EditableProjectPatch = {};
  if (typeof input.name === "string") patch.name = input.name;
  if (typeof input.intro === "string") patch.intro = input.intro;
  return patch;
}

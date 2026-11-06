/**
 * 媒体画幅、分辨率档位与时长档位的目录，以及排序和时长格式化工具。
 *
 * §7.1 的唯一数值源（docs/design-rules/DESIGN.md，D-010、D-013）：纯函数，无 IO；
 * 比例选择器、规格 chip、项目设置、交付档位都从这里取顺序与像素，不各自手写。
 *
 * 边界：只管展示层的顺序与像素，不决定生成比例——资产比例归 `assetSheetAspectForType`，
 * 视频比例归项目/轨道比例。
 * 不变量：目录八个画幅的像素宽高都是偶数（编码要求，`mediaFormat.test.ts` 逐值断言）。
 */

/** 目录内的八个固定画幅，形如 `"16:9"`（宽:高）。`adaptive` 不在其中：它是模型能力标记，由 `sortAspects` 单独置顶。 */
export type MediaAspect = "21:9" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16" | "2:3" | "3:2";
/** 像素表覆盖的三档分辨率；`RESOLUTION_ORDER` 里的厂商原生档（`768P`、`1K`、`2K`、`4K`）不在此列。 */
export type MediaResolutionTier = "480p" | "720p" | "1080p";

/** 目录的一行：目录既是展示顺序表（`order`）也是像素表，调用方按 `value` 查。 */
export interface MediaAspectCatalogEntry {
  /** 与模型能力声明里的比例字符串按字面比较；同一值在目录内唯一。 */
  readonly value: MediaAspect;
  /** 展示序号，1 起且与数组下标无关，`sortAspects` 按它排序。 */
  readonly order: number;
  /** 画幅名的 i18n key，规则是 `mediaAspect_` + 比例里的冒号换成下划线（如 `mediaAspect_9_16`）。 */
  readonly labelKey: string;
  /** 单位 px；三档齐全（480p/720p/1080p），调用方在目录内不必回退。 */
  readonly pixels: Readonly<Record<MediaResolutionTier, { width: number; height: number }>>;
}

/**
 * §7.1 表：六个常用画幅先按创作面板顺序排列，其余目录画幅保留在后，`order` 即展示序号。
 *
 * `adaptive` 不在这里——它不是固定像素比例，由 `sortAspects` 单独处理。
 */
export const MEDIA_ASPECT_CATALOG: readonly MediaAspectCatalogEntry[] = [
  {
    value: "21:9",
    order: 1,
    labelKey: "mediaAspect_21_9",
    pixels: {
      "480p": { width: 1120, height: 480 },
      "720p": { width: 1680, height: 720 },
      "1080p": { width: 2520, height: 1080 },
    },
  },
  {
    value: "16:9",
    order: 2,
    labelKey: "mediaAspect_16_9",
    pixels: {
      "480p": { width: 854, height: 480 },
      "720p": { width: 1280, height: 720 },
      "1080p": { width: 1920, height: 1080 },
    },
  },
  {
    value: "4:3",
    order: 3,
    labelKey: "mediaAspect_4_3",
    pixels: {
      "480p": { width: 640, height: 480 },
      "720p": { width: 960, height: 720 },
      "1080p": { width: 1440, height: 1080 },
    },
  },
  {
    value: "1:1",
    order: 4,
    labelKey: "mediaAspect_1_1",
    pixels: {
      "480p": { width: 480, height: 480 },
      "720p": { width: 720, height: 720 },
      "1080p": { width: 1080, height: 1080 },
    },
  },
  {
    value: "3:4",
    order: 5,
    labelKey: "mediaAspect_3_4",
    pixels: {
      "480p": { width: 480, height: 640 },
      "720p": { width: 720, height: 960 },
      "1080p": { width: 1080, height: 1440 },
    },
  },
  {
    value: "9:16",
    order: 6,
    labelKey: "mediaAspect_9_16",
    pixels: {
      "480p": { width: 480, height: 854 },
      "720p": { width: 720, height: 1280 },
      "1080p": { width: 1080, height: 1920 },
    },
  },
  {
    value: "2:3",
    order: 7,
    labelKey: "mediaAspect_2_3",
    pixels: {
      "480p": { width: 480, height: 720 },
      "720p": { width: 720, height: 1080 },
      "1080p": { width: 1080, height: 1620 },
    },
  },
  {
    value: "3:2",
    order: 8,
    labelKey: "mediaAspect_3_2",
    pixels: {
      "480p": { width: 720, height: 480 },
      "720p": { width: 1080, height: 720 },
      "1080p": { width: 1620, height: 1080 },
    },
  },
] as const;

const ASPECT_ORDER_BY_VALUE: ReadonlyMap<string, number> = new Map(
  MEDIA_ASPECT_CATALOG.map((entry) => [entry.value, entry.order]),
);

const ADAPTIVE_ASPECT = "adaptive";

/**
 * B2：按目录序排列画幅。目录外的画幅保留，排在已知画幅之后并保持输入中的相对先后；
 * `adaptive` 若存在恒在首位。只排序，不去重，重复值原样保留。
 */
export function sortAspects(values: readonly string[]): string[] {
  const adaptive: string[] = [];
  const known: { value: string; order: number; index: number }[] = [];
  const unknown: { value: string; index: number }[] = [];

  values.forEach((value, index) => {
    if (value === ADAPTIVE_ASPECT) {
      adaptive.push(value);
      return;
    }
    const order = ASPECT_ORDER_BY_VALUE.get(value);
    if (order !== undefined) {
      known.push({ value, order, index });
    } else {
      unknown.push({ value, index });
    }
  });

  known.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.index - b.index));
  unknown.sort((a, b) => a.index - b.index);

  return [
    ...adaptive,
    ...known.map((entry) => entry.value),
    ...unknown.map((entry) => entry.value),
  ];
}

/**
 * B3：(已知画幅, 像素表档位 480p/720p/1080p) → §7.1 表的像素尺寸。
 *
 * 目录外画幅与厂商原生档（如 `"768P"`、`"2K"`）返回 `null`——调用方此时只显示档名，不推算像素。
 */
export function aspectPixels(
  aspect: string,
  tier: string,
): { width: number; height: number } | null {
  const entry = MEDIA_ASPECT_CATALOG.find((candidate) => candidate.value === aspect);
  if (!entry) return null;
  if (tier !== "480p" && tier !== "720p" && tier !== "1080p") return null;
  return entry.pixels[tier];
}

/**
 * §7.1：分辨率档位的展示顺序——480p → 720p → 1080p → 768P（厂商原生档，按厂商原文显示）
 * → 1K → 1.5K → 2K → 4K。图片模型的 K 梯从 1K 起步（如 Seedream 全系声明 1K/2K/4K），
 * 1K 短边 1024 < 1.5K 短边 1080（`resolutionShortEdge`）。
 */
export const RESOLUTION_ORDER = [
  "480p",
  "720p",
  "1080p",
  "768P",
  "1K",
  "1.5K",
  "2K",
  "4K",
] as const;

const RESOLUTION_ORDER_BY_LOWER: ReadonlyMap<string, number> = new Map(
  RESOLUTION_ORDER.map((value, index) => [value.toLowerCase(), index]),
);

/**
 * 按 `RESOLUTION_ORDER` 排列分辨率；匹配忽略大小写，输出保留各值的原始写法。
 *
 * 未知分辨率排在已知的之后，保持输入中的相对先后。
 */
export function sortResolutions(values: readonly string[]): string[] {
  const known: { value: string; order: number; index: number }[] = [];
  const unknown: { value: string; index: number }[] = [];

  values.forEach((value, index) => {
    const order = RESOLUTION_ORDER_BY_LOWER.get(value.toLowerCase());
    if (order !== undefined) {
      known.push({ value, order, index });
    } else {
      unknown.push({ value, index });
    }
  });

  known.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.index - b.index));
  unknown.sort((a, b) => a.index - b.index);

  return [...known.map((entry) => entry.value), ...unknown.map((entry) => entry.value)];
}

/** §7.1：时长 chip 的展示顺序，单位秒——5 → 10 → 8 → 6 → 4，其余按时长升序排在其后。 */
export const DURATION_ORDER = [5, 10, 8, 6, 4] as const;

const DURATION_ORDER_BY_VALUE: ReadonlyMap<number, number> = new Map(
  DURATION_ORDER.map((value, index) => [value, index]),
);

/**
 * 按 `DURATION_ORDER` 排列时长（单位秒）；未知时长按时长升序排在已知的之后。
 */
export function sortDurations(values: readonly number[]): number[] {
  const known: { value: number; order: number; index: number }[] = [];
  const unknown: number[] = [];

  values.forEach((value, index) => {
    const order = DURATION_ORDER_BY_VALUE.get(value);
    if (order !== undefined) {
      known.push({ value, order, index });
    } else {
      unknown.push(value);
    }
  });

  known.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.index - b.index));
  unknown.sort((a, b) => a - b);

  return [...known.map((entry) => entry.value), ...unknown];
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

/**
 * B8：把秒数格式化成 `m:ss`（不足 3600s）或 `h:mm:ss`。
 *
 * 小数秒向下取整；非有限值或负数返回 `"—"`，同一个占位不区分原因。
 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(secs)}`;
  }
  return `${minutes}:${pad2(secs)}`;
}

/** 上传支持的媒体种类。 */
export type UploadMediaKind = "image" | "video" | "audio";

/**
 * 上传允许的 MIME 到媒体种类的映射；不在表里的类型按 `unsupported_mime` 拒绝。
 * 服务端上传准入与前端剪贴板分发共用这一份，不各写一张表。
 */
export const UPLOAD_MIME_KIND: Readonly<Record<string, UploadMediaKind>> = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "video/mp4": "video",
  "video/webm": "video",
  "video/quicktime": "video",
  "audio/mpeg": "audio",
  "audio/wav": "audio",
  "audio/mp4": "audio",
  "audio/ogg": "audio",
};

/**
 * 各媒体种类的单文件上传上限，单位 bytes：图片与音频 50 MiB、视频 500 MiB。
 * 单次写请求另受 `API_MUTATION_MAX_BYTES`（32 MiB）约束，有效上限取两者较小值。
 * 上限只在这里声明一次，服务端准入与前端预检都从这里取值。
 */
export const UPLOAD_LIMITS: Readonly<Record<UploadMediaKind, number>> = {
  image: 50 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  video: 500 * 1024 * 1024,
};

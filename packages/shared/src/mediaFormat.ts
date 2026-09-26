/**
 * Media aspect / resolution / duration catalog and formatting helpers.
 *
 * Single value source for §7.1 of docs/designs/2026-09-25-视觉规范.md (D-010, D-013):
 * pure functions, no IO. Every aspect/resolution/duration picker, spec chip,
 * project setting, and delivery tier reads from this module instead of
 * hand-rolled orderings.
 */

export type MediaAspect =
  | "9:16"
  | "16:9"
  | "1:1"
  | "3:4"
  | "4:3"
  | "21:9"
  | "2:3"
  | "3:2";
export type MediaResolutionTier = "480p" | "720p" | "1080p";

export interface MediaAspectCatalogEntry {
  readonly value: MediaAspect;
  readonly order: number;
  readonly labelKey: string;
  readonly pixels: Readonly<Record<MediaResolutionTier, { width: number; height: number }>>;
}

/**
 * §7.1 table. 20260926: eight catalog aspects ordered after the 即梦 reference
 * panel (常用 → 不常用: 1:1 → 3:4 → 16:9 → 4:3 → 9:16 → 2:3 → 3:2 → 21:9),
 * which added 2:3 / 3:2 and reordered the former six. `adaptive` is handled
 * separately by `sortAspects` (it is not a fixed-pixel aspect).
 */
export const MEDIA_ASPECT_CATALOG: readonly MediaAspectCatalogEntry[] = [
  {
    value: "1:1",
    order: 1,
    labelKey: "mediaAspect_1_1",
    pixels: {
      "480p": { width: 480, height: 480 },
      "720p": { width: 720, height: 720 },
      "1080p": { width: 1080, height: 1080 },
    },
  },
  {
    value: "3:4",
    order: 2,
    labelKey: "mediaAspect_3_4",
    pixels: {
      "480p": { width: 480, height: 640 },
      "720p": { width: 720, height: 960 },
      "1080p": { width: 1080, height: 1440 },
    },
  },
  {
    value: "16:9",
    order: 3,
    labelKey: "mediaAspect_16_9",
    pixels: {
      "480p": { width: 854, height: 480 },
      "720p": { width: 1280, height: 720 },
      "1080p": { width: 1920, height: 1080 },
    },
  },
  {
    value: "4:3",
    order: 4,
    labelKey: "mediaAspect_4_3",
    pixels: {
      "480p": { width: 640, height: 480 },
      "720p": { width: 960, height: 720 },
      "1080p": { width: 1440, height: 1080 },
    },
  },
  {
    value: "9:16",
    order: 5,
    labelKey: "mediaAspect_9_16",
    pixels: {
      "480p": { width: 480, height: 854 },
      "720p": { width: 720, height: 1280 },
      "1080p": { width: 1080, height: 1920 },
    },
  },
  {
    value: "2:3",
    order: 6,
    labelKey: "mediaAspect_2_3",
    pixels: {
      "480p": { width: 480, height: 720 },
      "720p": { width: 720, height: 1080 },
      "1080p": { width: 1080, height: 1620 },
    },
  },
  {
    value: "3:2",
    order: 7,
    labelKey: "mediaAspect_3_2",
    pixels: {
      "480p": { width: 720, height: 480 },
      "720p": { width: 1080, height: 720 },
      "1080p": { width: 1620, height: 1080 },
    },
  },
  {
    value: "21:9",
    order: 8,
    labelKey: "mediaAspect_21_9",
    pixels: {
      "480p": { width: 1120, height: 480 },
      "720p": { width: 1680, height: 720 },
      "1080p": { width: 2520, height: 1080 },
    },
  },
] as const;

const ASPECT_ORDER_BY_VALUE: ReadonlyMap<string, number> = new Map(
  MEDIA_ASPECT_CATALOG.map((entry) => [entry.value, entry.order]),
);

const ADAPTIVE_ASPECT = "adaptive";

/**
 * B2: known aspects sorted by catalog order; unknown aspects (outside the
 * catalog, e.g. "2:3") are kept, placed after all known aspects, in their
 * original relative order. `adaptive`, if present, is always first. Does not
 * dedupe beyond preserving the input (duplicates are kept).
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
 * B3: (known aspect, known tier 480p/720p/1080p) -> pixel dimensions from the
 * §7.1 table. Unknown aspect or vendor-native tier (e.g. "768P", "2K") ->
 * null; the caller only displays the tier name in that case.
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
 * §7.1: resolution tier display order — 720p (default) -> 1080p -> 768P
 * (vendor-native tier, shown verbatim) -> 480p -> 1.5K -> 2K -> 4K. The K
 * ladder (1.5K/2K/4K, 标清/高清/超清) follows the 即梦 reference panel
 * (20260926 图片规格对齐).
 */
export const RESOLUTION_ORDER = ["720p", "1080p", "768P", "480p", "1.5K", "2K", "4K"] as const;

const RESOLUTION_ORDER_BY_LOWER: ReadonlyMap<string, number> = new Map(
  RESOLUTION_ORDER.map((value, index) => [value.toLowerCase(), index]),
);

/**
 * Known resolutions sorted by RESOLUTION_ORDER (matched case-insensitively);
 * unknown resolutions are kept after known ones, in their original relative
 * order. Output preserves each value's original casing.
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

/** §7.1: duration chip display order — 5s -> 10s -> 8s -> 6s -> 4s -> other (ascending). */
export const DURATION_ORDER = [5, 10, 8, 6, 4] as const;

const DURATION_ORDER_BY_VALUE: ReadonlyMap<number, number> = new Map(
  DURATION_ORDER.map((value, index) => [value, index]),
);

/**
 * Known durations sorted by DURATION_ORDER; unknown durations are appended
 * after, sorted ascending.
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
 * B8: < 3600s -> "m:ss"; >= 3600s -> "h:mm:ss"; non-finite or negative ->
 * "—". Fractional seconds are rounded down.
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

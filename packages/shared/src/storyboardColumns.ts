/**
 * The storyboard shot-table column manifest — the single source of truth for
 * what columns a `<storyboardTable>` has, what header text each one uses, and
 * how a free-form header cell maps back to a canonical column.
 *
 * Previously this knowledge lived twice, with nothing keeping them in sync:
 *   - the storyboard-table skill hardcoded the Chinese table headers in prose;
 *   - the server's table parser (`storyboardTableParse.ts`) hardcoded the
 *     header-keyword → column matching.
 * A skill author renaming a header to something the parser didn't recognize
 * would silently drop that column. Both now derive from this manifest, and a
 * test pins the skill's documented headers against {@link classifyStoryboardHeader}.
 *
 * This is Phase 1 of the structured-output migration: collapse the column
 * structure into one declarative artifact before later replacing Markdown-table
 * capture with schema-validated tool writes.
 */

export type StoryboardColumnKey =
  | "order"
  | "visual"
  | "scene"
  | "assetNames"
  | "duration"
  | "shotSize"
  | "cameraMovement"
  | "action"
  | "facing"
  | "spatial"
  | "emotion"
  | "subtitle"
  | "soundEffects"
  | "assetIds";

export interface StoryboardColumnSpec {
  key: StoryboardColumnKey;
  /** Canonical header text the storyboard-table skill should emit. */
  header: string;
  /**
   * Whether a normalized header cell belongs to this column. Operates on `h`:
   * the header lowercased with all whitespace stripped (see
   * {@link classifyStoryboardHeader}).
   */
  match: (h: string) => boolean;
}

/**
 * Ordered most-specific-first: a header is classified by the first spec whose
 * `match` returns true. Order is load-bearing — e.g. "关联资产ID" must hit
 * `assetIds` before the broader `assetNames` "资产" check, and "序号" only
 * reaches `order` because no earlier column claims it.
 */
export const STORYBOARD_COLUMNS: StoryboardColumnSpec[] = [
  {
    key: "assetIds",
    header: "关联资产ID",
    match: (h) =>
      /(资产id|資產id|assetid|关联id|关联资产id)/.test(h) ||
      (h.includes("id") && h.includes("资产")),
  },
  {
    key: "assetNames",
    header: "关联资产名称",
    match: (h) =>
      h.includes("资产名称") ||
      h.includes("資產名稱") ||
      (h.includes("资产") && h.includes("名")) ||
      h.includes("资产") ||
      h.includes("資產") ||
      h.includes("asset"),
  },
  {
    key: "visual",
    header: "画面描述",
    match: (h) =>
      h.includes("画面") || h.includes("描述") || h.includes("visual") || h.includes("镜头描述"),
  },
  {
    key: "scene",
    header: "场景",
    match: (h) =>
      h.includes("场景") || h.includes("地点") || h.includes("scene") || h.includes("location"),
  },
  {
    key: "duration",
    header: "时长",
    match: (h) =>
      h.includes("时长") || h.includes("時長") || h.includes("duration") || h.includes("秒"),
  },
  {
    key: "shotSize",
    header: "景别",
    match: (h) => h.includes("景别") || h.includes("景別") || h.includes("shot"),
  },
  {
    key: "cameraMovement",
    header: "运镜",
    match: (h) =>
      h.includes("运镜") || h.includes("運鏡") || h.includes("镜头运动") || h.includes("camera"),
  },
  {
    key: "action",
    header: "角色动作",
    match: (h) => h.includes("角色动作") || h.includes("动作") || h.includes("action"),
  },
  {
    key: "facing",
    header: "朝向",
    match: (h) => h.includes("朝向") || h.includes("facing") || h.includes("orientation"),
  },
  {
    key: "spatial",
    header: "空间关系",
    match: (h) => h.includes("空间") || h.includes("空間") || h.includes("spatial"),
  },
  {
    key: "emotion",
    header: "情绪",
    match: (h) => h.includes("情绪") || h.includes("情緒") || h.includes("emotion"),
  },
  {
    key: "subtitle",
    header: "台词",
    match: (h) =>
      h.includes("台词") ||
      h.includes("台詞") ||
      h.includes("对白") ||
      h.includes("dialogue") ||
      h.includes("line"),
  },
  {
    key: "soundEffects",
    header: "音效",
    match: (h) =>
      h.includes("音效") || h.includes("声音") || h.includes("sound") || h.includes("sfx"),
  },
  {
    key: "order",
    header: "序号",
    match: (h) =>
      h.includes("序") || h.includes("镜号") || h.includes("编号") || h === "no" || h === "#",
  },
];

/** Canonical header row, in the manifest's declared order. */
export const STORYBOARD_TABLE_HEADERS: string[] = STORYBOARD_COLUMNS.map((col) => col.header);

/**
 * Map a free-form header cell to its canonical column, or null when none match.
 * Normalizes (lowercase + strip whitespace) before testing, so callers pass the
 * raw header text.
 */
export function classifyStoryboardHeader(raw: string): StoryboardColumnKey | null {
  const h = raw.toLowerCase().replace(/\s+/g, "");
  for (const col of STORYBOARD_COLUMNS) {
    if (col.match(h)) return col.key;
  }
  return null;
}

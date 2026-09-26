/**
 * 维护分镜 Markdown 表格的人类可读列清单与表头归类规则。
 *
 * 结构化镜头行由 `write_storyboard_rows` 写入；这里仅供 `storyboard_table` 技能渲染文档时使用。
 * 列名与匹配规则是唯一的清单 owner：技能文档里的表头必须能被这里的规则认出来，
 * `packages/skills/src/__tests__/storyboardColumns.test.ts` 会在技能改了表头却认不出时失败。
 */

/** 分镜表格支持的规范列标识。 */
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

/** 列标识、技能输出表头和自由表头匹配规则。 */
export interface StoryboardColumnSpec {
  key: StoryboardColumnKey;
  /** storyboard-table 技能应输出的规范表头。 */
  header: string;
  /**
   * 判断归一化表头是否属于该列。`h` 已转小写并移除全部空白，归一化由 `classifyStoryboardHeader` 执行。
   */
  match: (h: string) => boolean;
}

/**
 * 按匹配范围从具体到宽泛排列，首次命中即确定列。
 * 顺序不可互换：资产 ID 必须先于宽泛的资产名称匹配，序号则由末尾规则接收。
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

/** 按清单顺序生成的规范表头行。 */
export const STORYBOARD_TABLE_HEADERS: string[] = STORYBOARD_COLUMNS.map((col) => col.header);

/**
 * 将自由表头归类为规范列；未命中时返回 null。调用方传原始表头，本函数统一转小写并去除空白。
 */
export function classifyStoryboardHeader(raw: string): StoryboardColumnKey | null {
  const h = raw.toLowerCase().replace(/\s+/g, "");
  for (const col of STORYBOARD_COLUMNS) {
    if (col.match(h)) return col.key;
  }
  return null;
}

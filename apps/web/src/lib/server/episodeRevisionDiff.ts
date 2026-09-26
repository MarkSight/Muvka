/**
 * 单集修订快照的结构化 diff：给版本冲突提示与「保存点 vs 当前状态」的对比视图提供可读的
 * 变更列表。
 *
 * 行按集合名 + 稳定 id 对齐，字段比较用 JSON 全等；未知顶层字段与 schemaVersion 变化记进
 * `opaque`，不猜结构。`order` 单独归入 `reordered`，引用类字段归入 `referenceChanged`，
 * 其余算 `modified`。
 *
 * 边界：纯函数，不查库；键序不同会被判为不同值——两个输入必须来自同一序列化器。
 */
import type { EpisodeRevisionSnapshot } from "./episodeRevisionSerializer";

/** 一个字段的前后值；两侧都可能为 undefined（新增/删除）。 */
export interface EpisodeRevisionFieldChange {
  /** 变更字段名，与快照行里的键同名。 */
  field: string;
  /** 变更前的值，原样取自基线快照。 */
  before: unknown;
  /** 变更后的值，原样取自对比快照。 */
  after: unknown;
}

/** 一行的变更：要么给字段级差异，要么整行新增/删除（用 `before`/`after` 带整行）。 */
export interface EpisodeRevisionRowChange {
  /** 快照里的集合名，如 `storyboards`。 */
  collection: string;
  /** 行的稳定 id；`episode` 集合用剧集 id，缺失时回退字符串 `episode`。 */
  id: string;
  /** 字段级差异；整行新增/删除时省略。 */
  fields?: EpisodeRevisionFieldChange[];
  /** 删除时的原行。 */
  before?: Record<string, unknown>;
  /** 新增时的行。 */
  after?: Record<string, unknown>;
}

/** 一次快照对比的全部变更，按变更性质分桶。 */
export interface EpisodeRevisionDiff {
  /** 基线没有、当前有的行。 */
  added: EpisodeRevisionRowChange[];
  /** 基线有、当前没有的行。 */
  removed: EpisodeRevisionRowChange[];
  /** 内容字段变化的行，含 `episode` 单行集合。 */
  modified: EpisodeRevisionRowChange[];
  /** 只有 `order` 变化的行；排序变化不算内容修改。 */
  reordered: EpisodeRevisionRowChange[];
  /** 只有引用类字段变化的行：挂接关系变了，媒体内容未必变。 */
  referenceChanged: EpisodeRevisionRowChange[];
  /** 无法解释的顶层字段名或 `schemaVersion` 变化；读的人应回退到整快照对比。 */
  opaque: string[];
}

/** diff 覆盖的集合，顺序即输出里的分组顺序，必须与快照字段顺序一致。 */
const COLLECTIONS = [
  "workspaces",
  "storyboards",
  "storyboardAssets",
  "videoTracks",
  "videoTrackStoryboards",
  "videoTrackReferences",
] as const;
/** 视为「引用」而非内容的字段：变化时只提示挂接关系变了，不当作内容修改。 */
const REFERENCE_FIELDS = new Set([
  "trackId",
  "storyboardId",
  "videoTrackId",
  "assetId",
  "assetKind",
  "sourceKind",
  "sourceId",
  "role",
  "relatedAssetIds",
  "referenceAssetIds",
  "audioAssetIds",
]);

/** 深比较按 JSON 文本做全等；两个输入出自同一序列化器，键序一致。 */
function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** 逐字段比较两行，跳过 `id` 自身，按字段名排序让输出顺序可复现。 */
function fields(before: Record<string, unknown>, after: Record<string, unknown>) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => field !== "id" && !same(before[field], after[field]))
    .sort()
    .map((field) => ({ field, before: before[field], after: after[field] }));
}

/**
 * 按稳定 id 对齐两版快照，输出字段级差异。
 *
 * 未知顶层字段与 schemaVersion 变化放进 `opaque`，由调用方提示「无法自动解释，请人工对比」。
 * 同一行可能同时命中多类变更（如既改内容又改排序），各入各桶而不是互相覆盖。
 */
export function diffEpisodeRevisions(
  before: EpisodeRevisionSnapshot,
  after: EpisodeRevisionSnapshot,
): EpisodeRevisionDiff {
  const result: EpisodeRevisionDiff = {
    added: [],
    removed: [],
    modified: [],
    reordered: [],
    referenceChanged: [],
    opaque: [],
  };

  // 已知顶层字段之外的一律按不透明处理：快照将来加字段也不会被误报成删除。
  const knownRoot = new Set(["schemaVersion", "episode", ...COLLECTIONS]);
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!knownRoot.has(key)) result.opaque.push(key);
  }
  // schemaVersion 变了就无法逐字段对齐，明确标成不透明，不产出可能是错的 diff。
  if (before.schemaVersion !== after.schemaVersion) result.opaque.push("schemaVersion");

  const episodeChanges = fields(before.episode, after.episode);
  if (episodeChanges.length > 0) {
    result.modified.push({
      collection: "episode",
      id: String(after.episode.id ?? "episode"),
      fields: episodeChanges,
    });
  }

  for (const collection of COLLECTIONS) {
    const oldRows = new Map(before[collection].map((row) => [String(row.id), row]));
    const newRows = new Map(after[collection].map((row) => [String(row.id), row]));
    for (const [id, row] of newRows) {
      const old = oldRows.get(id);
      if (!old) {
        result.added.push({ collection, id, after: row });
        continue;
      }
      const changed = fields(old, row);
      // 一行可能同时命中多类变更，分别入桶，读的人各取所需。
      const order = changed.filter((item) => item.field === "order");
      const references = changed.filter((item) => REFERENCE_FIELDS.has(item.field));
      const regular = changed.filter(
        (item) => item.field !== "order" && !REFERENCE_FIELDS.has(item.field),
      );
      if (order.length > 0) result.reordered.push({ collection, id, fields: order });
      if (references.length > 0)
        result.referenceChanged.push({ collection, id, fields: references });
      if (regular.length > 0) result.modified.push({ collection, id, fields: regular });
    }
    for (const [id, row] of oldRows) {
      if (!newRows.has(id)) result.removed.push({ collection, id, before: row });
    }
  }

  result.opaque = [...new Set(result.opaque)].sort();
  return result;
}

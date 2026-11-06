/**
 * 画布节点搜索：按镜号 / 轨序号、名称、种类标签、提示词与备注正文给节点打分排序。
 *
 * 纯函数，不碰 DOM。查询与被匹配文本都先做 NFKC 归一并转小写；空查询返回空结果。
 * 打分取命中的最高一档：精确镜号 / 序号 1000 → 名称前缀 600 → 名称包含 400 → 种类标签包含 200 →
 * 提示词或备注正文包含 100；同分按画布上的 y、x（没有坐标的排最后），再按 id 稳定排序。
 * 设计：docs/designs/2026-11-05-画布与项目归档.md D-1106。
 */

/** 参与搜索的节点字段；`x` / `y` 是节点在画布上的位置，只用于同分排序。 */
export interface CanvasSearchNode {
  id: string;
  kind: string;
  name: string;
  title: string;
  index?: string;
  prompt: string;
  x?: number;
  y?: number;
}

export interface CanvasSearchResult {
  nodeId: string;
  score: number;
  label: string;
  kindLabel: string;
  index?: string;
}

const SCORE_EXACT_INDEX = 1000;
const SCORE_NAME_PREFIX = 600;
const SCORE_NAME_CONTAINS = 400;
const SCORE_KIND_LABEL = 200;
const SCORE_BODY = 100;

const normalize = (value: string) => value.normalize("NFKC").toLowerCase().trim();
/** 序号比较忽略轨序号的 `#` 前缀：`#5` 与 `5` 视为同一个。 */
const stripHash = (value: string) => value.replace(/^#/, "");

/**
 * 搜索节点，返回按分数降序的结果，最多 `limit` 条。
 * `noteText` 给备注节点取正文（备注正文不在节点字段里）。
 */
export function searchCanvasNodes<Node extends CanvasSearchNode>(
  nodes: Node[],
  query: string,
  kindLabel: (kind: Node["kind"]) => string,
  noteText: (nodeId: string) => string | undefined,
  limit = 20,
): CanvasSearchResult[] {
  const needle = normalize(query);
  if (!needle) return [];
  const scored: { result: CanvasSearchResult; x: number; y: number }[] = [];
  for (const node of nodes) {
    const names = [node.name, node.title].map(normalize).filter(Boolean);
    const label = kindLabel(node.kind);
    const body = normalize(node.kind === "note" ? (noteText(node.id) ?? "") : node.prompt);
    let score = 0;
    if (node.index && stripHash(normalize(node.index)) === stripHash(needle)) {
      score = SCORE_EXACT_INDEX;
    } else if (names.some((name) => name.startsWith(needle))) {
      score = SCORE_NAME_PREFIX;
    } else if (names.some((name) => name.includes(needle))) {
      score = SCORE_NAME_CONTAINS;
    } else if (normalize(label).includes(needle)) {
      score = SCORE_KIND_LABEL;
    } else if (body.includes(needle)) {
      score = SCORE_BODY;
    }
    if (score === 0) continue;
    scored.push({
      result: {
        nodeId: node.id,
        score,
        label: node.title || node.name,
        kindLabel: label,
        ...(node.index ? { index: node.index } : {}),
      },
      x: node.x ?? Number.POSITIVE_INFINITY,
      y: node.y ?? Number.POSITIVE_INFINITY,
    });
  }
  return scored
    .sort(
      (left, right) =>
        right.result.score - left.result.score ||
        left.y - right.y ||
        left.x - right.x ||
        left.result.nodeId.localeCompare(right.result.nodeId),
    )
    .slice(0, limit)
    .map((entry) => entry.result);
}

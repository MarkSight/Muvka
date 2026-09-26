/**
 * 瀑布视图的列数解析、簇级瀑布摆放与视口窗口化，只算几何不碰 DOM。
 *
 * 坐标约定：`x`/`y`/`width`/`height` 全部单位 px；`x` 相对内容区左边缘，`y` 相对所在 section 的
 * 内容区顶部（不含 section 头），`section.top` 相对滚动容器内容顶部。
 * 复杂度：`layoutWaterfall` 对每个条目只做常数次查表，`sliceVisibleEdges` 用一张全局位置索引
 * 把边过滤压到 O(条目数 + 边数)，不存在「每条边扫全表」的二次行为。
 * 边界：纯函数，无 React、无 InfiniteCanvas、无查询层（模块边界见 waterfall 设计文档 D-028 与
 *   `canvasViewModel.ts` 的同款约定）；读不到 DOM，容器宽度由调用方量好后传入。
 * 测试：`canvasWaterfallLayout.test.ts`（列数/摆放/切片）与 `InfiniteCanvasWaterfall.test.ts` 的窗口化用例，
 *   都是运行时断言，没有源码文本扫描。
 * @see docs/designs/2026-08-12-无限画布瀑布视图.md（L4 列分配、L10 窗口化与列宽密度档）
 */

import {
  COLUMN_GAP_BY_DENSITY,
  COLUMN_WIDTH_BY_DENSITY,
  MIN_COLUMN_WIDTH,
  type WaterfallDensity,
  type WaterfallEdgeInput,
} from "./canvasViewModel";
import type { WaterfallGroup } from "./canvasWaterfallGrouping";

/** 排布一次所需的全部输入；除 `groups` 外都是几何与密度参数。 */
export interface WaterfallLayoutInput {
  groups: WaterfallGroup[];
  /** 期望 > 0；<= 0（首帧还没量到尺寸）时按最小列宽回落，不抛异常 */
  containerWidth: number;
  density: WaterfallDensity;
  /** 由 item id 取「高/宽」比例；必须返回有限正数，否则按 `FALLBACK_RATIO` 处理 */
  ratioOf: (itemId: string) => number;
  headerHeight: number;
  /** 媒体块下方非媒体的附加高度（标题、按钮条等），单位 px */
  chromeHeight: number;
}

/** 一张卡片的最终摆位；同一列内的 `y` 保证互不重叠。 */
export interface WaterfallPlacedItem {
  id: string;
  x: number;
  /** 相对所在 section 内容区顶部（不含 section 头），单位 px */
  y: number;
  width: number;
  height: number;
}

/** 一个场次 section 的位置与内容；`top` 用于绝对定位和滚动跳转。 */
export interface WaterfallSection {
  key: number;
  /** 相对滚动容器内容顶部，单位 px */
  top: number;
  /** section 头 + 内容的总高，单位 px */
  height: number;
  items: WaterfallPlacedItem[];
}

/** 一次排布的完整结果；`sliceVisible`/`sliceVisibleEdges` 都基于它做窗口切片。 */
export interface WaterfallLayoutResult {
  columns: number;
  columnWidth: number;
  /** 所有 section 叠起来的总高，单位 px；窗口化后仍由它决定滚动条长度 */
  totalHeight: number;
  sections: WaterfallSection[];
}

/** 比例未知（媒体没量到、字段缺失）时的兜底「高/宽」，即常见的 16:9 横画幅。 */
const FALLBACK_RATIO = 9 / 16;

/** 比例只接受有限正数；0、负数、NaN 一律当未知处理，避免摆出负高度或穿透列高统计。 */
function sanitizeRatio(ratio: number): number {
  return Number.isFinite(ratio) && ratio > 0 ? ratio : FALLBACK_RATIO;
}

/**
 * 按容器宽度与密度档算列数与列宽：列宽取密度基准值不再拉伸，能放几列放几列（至少 1 列）。
 * 容器比一列还窄时退化成单列并把列宽收到容器宽度，但不再低于 `MIN_COLUMN_WIDTH`（宁可横向溢出）。
 */
function resolveColumns(
  containerWidth: number,
  density: WaterfallDensity,
): { columns: number; columnWidth: number } {
  if (containerWidth <= 0) return { columns: 1, columnWidth: MIN_COLUMN_WIDTH };
  const baseColumnWidth = COLUMN_WIDTH_BY_DENSITY[density];
  const gap = COLUMN_GAP_BY_DENSITY[density];
  if (containerWidth < baseColumnWidth) {
    return { columns: 1, columnWidth: Math.max(MIN_COLUMN_WIDTH, containerWidth) };
  }
  const columns = Math.max(1, Math.floor((containerWidth + gap) / (baseColumnWidth + gap)));
  return { columns, columnWidth: baseColumnWidth };
}

/**
 * 把一个组的簇逐个放进当前最矮的列，平手取下标最小的列（结果确定，不依赖遍历顺序）。
 * 同一簇的条目必须连续落在同一列，所以列高按簇累加；列高在每个 section 边界归零，section 纵向堆叠。
 */
export function layoutWaterfall(input: WaterfallLayoutInput): WaterfallLayoutResult {
  const { columns, columnWidth } = resolveColumns(input.containerWidth, input.density);
  const gap = COLUMN_GAP_BY_DENSITY[input.density];
  const sections: WaterfallSection[] = [];
  let cursorTop = 0;

  for (const group of input.groups) {
    const columnHeights = new Array<number>(columns).fill(0);
    const placed: WaterfallPlacedItem[] = [];
    const itemById = new Map(group.items.map((item) => [item.id, item]));

    for (const cluster of group.clusters) {
      let columnIndex = 0;
      for (let c = 1; c < columns; c++) {
        if ((columnHeights[c] ?? 0) < (columnHeights[columnIndex] ?? 0)) columnIndex = c;
      }
      let y = columnHeights[columnIndex] ?? 0;
      const x = columnIndex * (columnWidth + gap);
      for (const itemId of cluster) {
        if (!itemById.has(itemId)) continue;
        const ratio = sanitizeRatio(input.ratioOf(itemId));
        const height = Math.round(columnWidth * ratio) + input.chromeHeight;
        placed.push({ id: itemId, x, y, width: columnWidth, height });
        y += height + gap;
      }
      columnHeights[columnIndex] = y;
    }

    const contentHeight = Math.max(0, ...columnHeights);
    const sectionHeight = input.headerHeight + contentHeight;
    sections.push({ key: group.key, top: cursorTop, height: sectionHeight, items: placed });
    cursorTop += sectionHeight;
  }

  return { columns, columnWidth, totalHeight: cursorTop, sections };
}

/**
 * section 级窗口化（L10）：`[top, top+height]` 与「滚动位置 ± overscan」窗口相交的 section
 * 整段渲染（含其中全部卡片），不相交的整段跳过。被跳过的 section 仍经 `layoutWaterfall` 计入
 * `totalHeight`，滚动条长度因此保持稳定。纯函数，不读 DOM、不改输入。
 */
export function sliceVisible(
  result: WaterfallLayoutResult,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): { sections: WaterfallSection[]; visibleItemIds: Set<string> } {
  const windowTop = scrollTop - overscan;
  const windowBottom = scrollTop + viewportHeight + overscan;
  const sections: WaterfallSection[] = [];
  const visibleItemIds = new Set<string>();
  for (const section of result.sections) {
    const sectionBottom = section.top + section.height;
    if (sectionBottom < windowTop || section.top > windowBottom) continue;
    sections.push(section);
    for (const item of section.items) visibleItemIds.add(item.id);
  }
  return { sections, visibleItemIds };
}

/**
 * 只返回纵向跨度与 overscan 窗口相交的边：跨度取两端点包围盒的并集（`min(top)` 到 `max(bottom)`），
 * 所以两端都在窗口外但中间跨过窗口的边仍会保留。端点位置来自一张全局索引，单次 O(条目数 + 边数)，
 * 不存在「每条边扫全表」的 O(条目数 × 边数)；端点没被摆放（条目被筛掉或不属于本结果）的边直接丢弃。
 */
export function sliceVisibleEdges(
  result: WaterfallLayoutResult,
  edges: WaterfallEdgeInput[],
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): WaterfallEdgeInput[] {
  const windowTop = scrollTop - overscan;
  const windowBottom = scrollTop + viewportHeight + overscan;
  const bounds = new Map<string, { top: number; bottom: number }>();
  for (const section of result.sections) {
    for (const item of section.items) {
      const top = section.top + item.y;
      bounds.set(item.id, { top, bottom: top + item.height });
    }
  }
  const visible: WaterfallEdgeInput[] = [];
  for (const edge of edges) {
    const from = bounds.get(edge.from);
    const to = bounds.get(edge.to);
    if (!from || !to) continue;
    const top = Math.min(from.top, to.top);
    const bottom = Math.max(from.bottom, to.bottom);
    if (bottom < windowTop || top > windowBottom) continue;
    visible.push(edge);
  }
  return visible;
}

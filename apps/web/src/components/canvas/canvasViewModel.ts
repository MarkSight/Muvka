/**
 * 瀑布视图的数据契约与投影：把画布节点投影成瀑布 item，并集中放各档几何常量。
 *
 * 模块边界（D-028，硬约束）：本文件与所有下游 waterfall 模块（`canvasWaterfallGrouping.ts`、
 *   `canvasWaterfallLayout.ts`、`canvasMediaRatio.ts`、`canvasViewPreferences.ts`、
 *   `canvasRelationHighlight.ts`）不得 import React、不得 import `InfiniteCanvas.tsx`、
 *   不得 import `@/lib/api` 或任何 query 层；只接受这里定义的数据形状。违反即设计偏离。
 * 被 `canvasViewModel.test.ts` 按源码文本扫描：只检查以 import 开头的行是否引入上述三类模块，
 *   注释里提到 `InfiniteCanvas.tsx` 的名字没有问题。
 * 影响面：这里的密度/几何常量被瀑布分组与布局、`CanvasCard.tsx`、`CanvasToolbar.tsx`、
 *   `CanvasInspectorPanel.tsx` 共用，改数值会同时改动这几处的几何。
 */
import { assetSheetAspectForType } from "@markartland/shared/projectOptions";

/** 画布两种视图：瀑布（默认）与关系图。 */
export type CanvasViewMode = "waterfall" | "graph";

/** 瀑布密度档，决定列宽与列间距。 */
export type WaterfallDensity = "compact" | "comfortable" | "spacious";

/** 瀑布 item 的四种来源，对应旧管线节点；视听方案种类不进瀑布。 */
export type WaterfallItemKind = "asset" | "derived" | "storyboard" | "track";

/** 归不到任何场景的 item 用的哨兵场景键；不是真实集号。 */
export const UNGROUPED_SCENE = -1;

/** 每档密度的卡片宽度（px）。 */
export const COLUMN_WIDTH_BY_DENSITY: Record<WaterfallDensity, number> = {
  compact: 240,
  comfortable: 300,
  spacious: 360,
};

/** 每档密度的列间距（px）。 */
export const COLUMN_GAP_BY_DENSITY: Record<WaterfallDensity, number> = {
  compact: 12,
  comfortable: 16,
  spacious: 20,
};

/** 单列允许收缩到的最小宽度（px）：容器比一列还窄时列宽收到容器宽度但不低于它（宁可横向溢出）。 */
export const MIN_COLUMN_WIDTH = 200;

/** 虚拟滚动的 overscan 窗口，单位是「视口高度的倍数」。 */
export const WATERFALL_OVERSCAN_SCREENS = 1.5;

/** 两个视图中非高亮边的透明度；两处必须一致，否则切换视图时明暗会跳。 */
export const EDGE_DIM_OPACITY = 0.25;

/** 检查器面板宽度的默认值（px）。 */
export const DEFAULT_INSPECTOR_WIDTH = 320;
/** 检查器面板可拖/可键盘调整的宽度区间（px），含端点。 */
export const INSPECTOR_WIDTH_RANGE: readonly [number, number] = [280, 640];

/** 卡片媒体区之外的高度（px）：身份条 + 主操作条；与 `canvasGraph.CANVAS_NODE_CHROME_HEIGHT` 同值。 */
export const CARD_CHROME_HEIGHT = 64;

/** 粘性场景标题的高度（px）；瀑布视图的 section 定位与滚动定位都按它扣减。 */
export const SECTION_HEADER_HEIGHT = 32;

/** 学习到的媒体比例与在用比例相对差小于此值时忽略（防抖）；放在这里让 `canvasMediaRatio.ts`
 *  与设计文档引用同一个常量。 */
export const RATIO_REFLOW_THRESHOLD = 0.02;

/** 投影输入的 item 形状，与画布节点解耦，便于单测构造。 */
export interface WaterfallItemInput {
  /** `${prefix}:${refId}`，与 `InfiniteCanvas.tsx` 的 `CanvasNode.id` 同一 id 空间。 */
  id: string;
  kind: WaterfallItemKind;
  /** 仅 `kind === "derived"`：基础资产（素材）id。 */
  baseAssetId?: string;
  /** 仅 `kind === "storyboard"`：归属集号。 */
  sceneNo?: number;
  /** 分镜/视频轨有生产顺序；缺省按 0 参与稳定排序。 */
  order?: number;
  /** 稳定排序键；投影时源缺失则填 0。 */
  createdAt: number;
  /** 规范化后的检索文本：name/title/subtitle/prompt 去空白、小写、空格连接。 */
  searchText: string;
  /** 还没学到真实媒体比例时用的占位高宽比（height/width），恒大于 0。 */
  placeholderRatio: number;
}

/** 瀑布视图里的边种类：分镜-素材、轨-分镜，以及素材与派生素材之间的结构边。 */
export type EdgeKind = "storyboard_asset" | "track_storyboard" | "asset_variation";

/** 一条瀑布边；`from`/`to` 都是 item id。 */
export interface WaterfallEdgeInput {
  from: string;
  to: string;
  kind: EdgeKind;
}

/**
 * 投影所需的最小只读节点形状。
 *
 * 故意定义在本地而不是 import `InfiniteCanvas.tsx` 的 `CanvasNode`：本模块不得依赖
 * InfiniteCanvas.tsx（D-028），调用点的 `CanvasNode` 在结构上自动满足这个接口。
 */
export interface CanvasNodeProjectionSource {
  id: string;
  kind: WaterfallItemKind;
  baseAssetId?: string;
  sceneNo?: number;
  order?: number;
  createdAt?: number;
  name?: string;
  title?: string;
  subtitle?: string;
  prompt?: string;
  /** 仅 `kind === "asset"` 有意义：驱动设定图比例兜底。 */
  assetType?: string;
}

/** 画幅字符串无法解析时的兜底高宽比（对应 16:9）。 */
const FALLBACK_PLACEHOLDER_RATIO = 9 / 16;

/** 把四个文本字段拼成检索文本：空值过滤、去首尾空白、小写、空格连接。 */
function normalizeSearchText(node: CanvasNodeProjectionSource): string {
  return [node.name, node.title, node.subtitle, node.prompt]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter((part) => part.length > 0)
    .join(" ")
    .toLowerCase();
}

/**
 * 镜像 `InfiniteCanvas.tsx` 的本地 `nodePreviewRatio`：asset（不含 clip/audio）与 derived
 * 用该类型的设定图比例，其余（storyboard、track、clip/audio 资产）用项目比例。
 *
 * 故意复制而不是 import：本模块不得 import InfiniteCanvas.tsx（D-028）；两边口径要一起改。
 */
function nodePreviewRatioString(node: CanvasNodeProjectionSource, projectRatio: string): string {
  if (node.kind === "asset" && node.assetType !== "clip" && node.assetType !== "audio")
    return assetSheetAspectForType(node.assetType);
  if (node.kind === "derived") return assetSheetAspectForType(null);
  return projectRatio;
}

/** 画幅字符串转高宽比（height/width）；空值、零或负数、解析失败都退回 16:9 兜底。 */
function resolvePlaceholderRatio(ratioString: string): number {
  const [w, h] = ratioString.split(":").map(Number);
  if (!w || !h || !(w > 0) || !(h > 0)) return FALLBACK_PLACEHOLDER_RATIO;
  const ratio = h / w;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : FALLBACK_PLACEHOLDER_RATIO;
}

/**
 * 把画布节点投影成瀑布 item：纯函数、幂等，坏输入不抛错，总是返回数组。
 *
 * 丢弃没有字符串 id 的项；重复 id 只保留第一条（开发环境打一条 warn）。
 * `createdAt` 非有限数按 0 处理，保证排序稳定；画幅取该节点的预览比例。
 */
export function projectWaterfallItems<T extends CanvasNodeProjectionSource>(
  nodes: T[],
  projectRatio: string,
): WaterfallItemInput[] {
  const seen = new Set<string>();
  const items: WaterfallItemInput[] = [];
  for (const node of nodes ?? []) {
    if (!node || typeof node.id !== "string") continue;
    if (seen.has(node.id)) {
      // 重复 id 会让 React key 与边的端点解析出错，这里直接跳过并只在开发环境提示。
      if (process.env.NODE_ENV !== "production") {
        console.warn(`[canvasViewModel] duplicate waterfall item id ignored: ${node.id}`);
      }
      continue;
    }
    seen.add(node.id);
    items.push({
      id: node.id,
      kind: node.kind,
      baseAssetId: node.baseAssetId,
      sceneNo: node.sceneNo,
      order: node.order,
      createdAt:
        typeof node.createdAt === "number" && Number.isFinite(node.createdAt) ? node.createdAt : 0,
      searchText: normalizeSearchText(node),
      placeholderRatio: resolvePlaceholderRatio(nodePreviewRatioString(node, projectRatio)),
    });
  }
  return items;
}

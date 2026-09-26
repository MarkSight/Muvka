/**
 * 无限画布的图契约：节点种类、端口能力、连线合法性、节点几何与边路径。
 *
 * 定位：画布是业务行之上的图视图，拖拽建节点与连线最终都落到真实业务行。本文件只判定
 *   「能不能连、连出什么 payload、节点画多大、边画到哪」；建节点由
 *   `/api/projects/[projectId]/canvas/node` 在一个事务里写业务行、join 行与画布位置，本文件不写库。
 * 不变量：
 *   1. `connectionPayload` 是连线合法性的权威闸门，`canvasConnectReason.ts` 只提供理由文案；
 *   2. 旧管线的方向固定为 `assets/derivedAssets → storyboards → videoTracks`，不允许反向或跳级；
 *   3. 所有几何都是画布世界坐标（px），单位与缩放无关；`canvasNodeDimensions` 只算尺寸。
 * 同构：`canvasConnectReason.ts` 的理由表、`InfiniteCanvas.tsx` 的节点端口渲染都依赖这里的判定，
 *   改判定时要一起看。
 */

/**
 * 画布节点种类。
 *
 * 旧四种是原有的 图片 → 分镜 → 视频 管线；后五种是视听创作方案（Audio-Visual Creative Plan）
 * 的原生音视频生产种类：
 *
 * - `resource`：参考图、参考视频、参考音频
 * - `operation`：准备 / 生成 / 评估 / 修复 / 合成 / 交付
 * - `gate`：素材、模型、评审、质量检查点
 * - `group`：叙事单元容器
 * - `note`：用户批注（不对 provider 可见）
 *
 * 历史图里可能还有 `tts_generation`、`video_lipsync` 与独立的 voice_binding 节点，它们不在这个
 * 联合类型里，由 `InfiniteCanvas.tsx` 的 `legacyOnly` 标记识别；新建图不得再产生它们。
 */
export type CanvasNodeKind =
  | "asset"
  | "derived"
  | "storyboard"
  | "track"
  // 视听创作方案 (Audio-Visual Creative Plan) node kinds
  | "resource"
  | "operation"
  | "gate"
  | "group"
  | "note";

/** 画布上「新建节点」时可选的目标种类；`asset`/`track`/`note` 不在其中，它们不能作为新建产物。 */
export type CanvasCreateNodeKind =
  | "derived"
  | "storyboard"
  | "track"
  | "resource"
  | "operation"
  | "gate"
  | "group"
  | "note";

/** 画布内容坐标（px），与视口平移/缩放无关；屏幕位置由外层的 translate + scale 换算。 */
export interface CanvasPoint {
  x: number;
  y: number;
}

/** 计算节点尺寸的输入；`previewRatio` 是节点自己的画幅，`projectRatio` 是项目画幅。 */
export interface CanvasNodeDimensionsInput {
  previewRatio: string;
  projectRatio: string;
  baseWidth?: number;
  chromeHeight?: number;
}

/** 节点的三个高度口径（px）：媒体区高度与含 chrome 的总高度分开给布局用。 */
export interface CanvasNodeDimensions {
  width: number;
  mediaHeight: number;
  height: number;
}

/** 节点最小基准宽度（px），也是面积换算的下限。 */
export const CANVAS_NODE_BASE_WIDTH = 168;
/** 节点非媒体部分高度（px）：身份条 + 操作条之和，与 `canvasViewModel.ts` 的 `CARD_CHROME_HEIGHT` 同值。 */
export const CANVAS_NODE_CHROME_HEIGHT = 64;

/*
 * §2.6 登记分类色：canvas 节点色编码的是「节点种类」（类别），不是状态，
 * 因此消费 kind-* 分类色（唯一作用域：≤14px 的类型字形/轨道条），而非 Tailwind 原色。
 * 四个旧管线种类保持互不相同（canvasConnectReason.test.ts 锁定 distinct），
 * 按媒体主导类型映射：asset/derived = 参考素材，storyboard = 图片，
 * track = 视频；方案种类复用同一组登记色。
 */
const NODE_KIND_COLORS: Record<CanvasNodeKind, string> = {
  asset: "bg-kind-reference",
  derived: "bg-kind-image",
  storyboard: "bg-kind-text",
  track: "bg-kind-video",
  // 视听创作方案 node kinds
  resource: "bg-kind-reference",
  operation: "bg-kind-video",
  gate: "bg-kind-text",
  group: "bg-kind-audio",
  note: "bg-fg-subtle",
};

/** 边色表：种类色沿用到连线上（与 `NODE_KIND_COLORS` 同一组登记分类色）。 */
const EDGE_KIND_COLORS: Record<CanvasNodeKind, string> = {
  asset: "stroke-kind-reference text-kind-reference",
  derived: "stroke-kind-image text-kind-image",
  storyboard: "stroke-kind-text text-kind-text",
  track: "stroke-kind-video text-kind-video",
  resource: "stroke-kind-reference text-kind-reference",
  operation: "stroke-kind-video text-kind-video",
  gate: "stroke-kind-text text-kind-text",
  group: "stroke-kind-audio text-kind-audio",
  note: "stroke-fg-subtle text-fg-subtle",
};

/** 节点种类色（`bg-*`），用于 ≤14px 的圆点/字形；取值表见上方注释。 */
export function nodeKindColor(kind: CanvasNodeKind): string {
  return NODE_KIND_COLORS[kind];
}

/**
 * 边色，按**目标**节点种类取，因此所有指向同一种类的边同色。
 *
 * 返回两个类名：`stroke-*` 给路径描边，`text-*` 给边标签，两者必须成对使用。
 */
export function edgeKindColor(toKind: CanvasNodeKind): string {
  return EDGE_KIND_COLORS[toKind];
}

/**
 * 端口能力：`output` 为真才能拖出线，`input` 为真才能接入线。
 *
 * 旧管线里 `asset` 只有输出（数据源头）、`track` 只有输入（终点）；视听方案里
 * `resource` 只有输出、`group` 只有输入。端口渲染与拖拽校验都读这里，不要各自判断种类。
 */
export function nodePortCapabilities(kind: CanvasNodeKind) {
  return {
    input:
      kind === "derived" ||
      kind === "storyboard" ||
      kind === "track" ||
      kind === "operation" ||
      kind === "gate" ||
      kind === "group",
    output:
      kind === "asset" ||
      kind === "derived" ||
      kind === "storyboard" ||
      kind === "resource" ||
      kind === "operation" ||
      kind === "gate",
  };
}

/**
 * 从某个种类新建下游节点时允许的目标种类（不含连线判定）。
 *
 * `asset` 只能派生素材或分镜，`derived` 只能分镜，`storyboard` 只能视频轨或操作，
 * `group` 是容器可放任意方案种类；`track` 与 `note` 没有下游，返回空数组。
 */
export function compatibleCreateKinds(kind: CanvasNodeKind): CanvasCreateNodeKind[] {
  if (kind === "asset") return ["derived", "storyboard"];
  if (kind === "derived") return ["storyboard"];
  if (kind === "storyboard") return ["track", "operation"];
  if (kind === "resource") return ["operation"];
  if (kind === "operation") return ["operation", "gate"];
  if (kind === "gate") return ["operation"];
  if (kind === "group") return ["resource", "operation", "gate", "note"];
  return [];
}

/**
 * 连线合法性的权威判定：合法返回后端建连要的 payload，非法返回 null。
 *
 * null 是唯一的失败信号，不带错误码；调用方要理由文案时配 `canvasConnectReason.ts`。
 * 覆盖旧管线的两条边（`storyboard_asset`、`track_storyboard`）与视听方案的四条
 * （`operation_material`、`operation_flow`、`operation_gate`、`gate_downstream`）。
 * payload 里的 id 用 `refId`（业务行 id），不是画布节点 id。
 */
export function connectionPayload(
  from: { kind: CanvasNodeKind; refId: string },
  to: { kind: CanvasNodeKind; refId: string },
): Record<string, unknown> | null {
  if ((from.kind === "asset" || from.kind === "derived") && to.kind === "storyboard") {
    return {
      type: "storyboard_asset",
      storyboardId: to.refId,
      assetId: from.refId,
      assetKind: from.kind === "derived" ? "derived_asset" : "asset",
    };
  }
  if (from.kind === "storyboard" && to.kind === "track") {
    return {
      type: "track_storyboard",
      videoTrackId: to.refId,
      storyboardId: from.refId,
    };
  }
  // 视听创作方案 connections
  if (from.kind === "resource" && to.kind === "operation") {
    return {
      type: "operation_material",
      operationId: to.refId,
      materialId: from.refId,
      role: "reference",
    };
  }
  if (from.kind === "operation" && to.kind === "operation") {
    return {
      type: "operation_flow",
      fromOperationId: from.refId,
      toOperationId: to.refId,
    };
  }
  if (from.kind === "operation" && to.kind === "gate") {
    return {
      type: "operation_gate",
      operationId: from.refId,
      gateId: to.refId,
    };
  }
  if (from.kind === "gate" && to.kind === "operation") {
    return {
      type: "gate_downstream",
      gateId: from.refId,
      operationId: to.refId,
    };
  }
  return null;
}

/**
 * 生成两点之间的三次贝塞尔 SVG 路径（世界坐标 px）。
 *
 * 控制点水平偏移取 `max(48, |dx| * 0.5)`：竖直相邻的节点也给足弧度，
 * 近距边不会退化成直线，同时远距边不会甩出夸张的弯。
 */
export function canvasEdgePath(from: CanvasPoint, to: CanvasPoint): string {
  const controlOffset = Math.max(48, Math.abs(to.x - from.x) * 0.5);
  return `M ${from.x} ${from.y} C ${from.x + controlOffset} ${from.y}, ${to.x - controlOffset} ${to.y}, ${to.x} ${to.y}`;
}

/**
 * 按「媒体面积与项目画幅下的基准卡一致」反推节点宽度，再乘节点画幅得到媒体高度。
 *
 * 结果取整（px）：宽度不小于 `baseWidth`，所以竖版画幅的节点更高而不是更窄，
 * 同一项目里不同画幅的节点媒体面积接近，视觉重量一致。
 */
export function canvasNodeDimensions({
  previewRatio,
  projectRatio,
  baseWidth = CANVAS_NODE_BASE_WIDTH,
  chromeHeight = CANVAS_NODE_CHROME_HEIGHT,
}: CanvasNodeDimensionsInput): CanvasNodeDimensions {
  const previewAspect = aspectHeight(previewRatio);
  const projectAspect = aspectHeight(projectRatio);
  const projectMediaArea = baseWidth * (baseWidth * projectAspect);
  const width = Math.max(baseWidth, Math.round(Math.sqrt(projectMediaArea / previewAspect)));
  const mediaHeight = Math.round(width * previewAspect);
  return { width, mediaHeight, height: mediaHeight + chromeHeight };
}

/** 画幅字符串（`"16:9"`）转高度/宽度比；空值、非正数或解析失败一律按 16:9 处理。 */
function aspectHeight(ratio: string): number {
  const [w, h] = ratio.split(":").map(Number);
  return w && h && w > 0 && h > 0 ? h / w : 9 / 16;
}

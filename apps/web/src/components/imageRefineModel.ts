/**
 * 精修对话框的纯状态与请求拼装（D-716）：哪些模式可用、能否提交、spec / 宫格请求体、蒙版导出与坐标换算。
 *
 * 数据通道：`refine-options` 响应 → 本模块纯函数 → `ImageRefineDialog` 渲染与提交；本模块不发请求、
 * 不碰 DOM（画布像素由调用方传入）。
 * 边界：spec 形状以服务端 `RefineSpecSchema` 为准（只带本模式字段），宫格请求体以 grid-split 路由的
 * `Body` 为准；能力解析归服务端，这里只读取 `available`，不猜测。
 */
import {
  GRID_PRESETS,
  type GridLayout,
  LIGHTING_PRESETS,
  type LightingPreset,
  type LightingSpec,
} from "@muvka/shared";

/** 精修对话框的四个模式；前三个对应服务端 `RefineMode`，`grid_split` 是本地宫格切分。 */
export type RefineDialogMode = "inpaint" | "mark_edit" | "view_relight" | "grid_split";

/** 模式在分段控件里的固定顺序。 */
export const REFINE_MODE_ORDER: RefineDialogMode[] = [
  "inpaint",
  "mark_edit",
  "view_relight",
  "grid_split",
];

/** `refine-options` 路由的响应形状。 */
export interface RefineOptions {
  source: { ready: boolean; reason: string | null; width: number | null; height: number | null };
  capabilities: {
    modelRef: string | null;
    referenceLimit: number;
    modes: Record<
      "inpaint" | "mark_edit" | "view_relight",
      { available: boolean; reason: string | null }
    >;
  };
  gridSplit: { available: boolean };
}

/** 只返回可用模式；来源不可用时一个都不给（宫格切分也依赖来源就绪）。 */
export function availableRefineModes(options: RefineOptions): RefineDialogMode[] {
  if (!options.source.ready) return [];
  return REFINE_MODE_ORDER.filter((mode) =>
    mode === "grid_split"
      ? options.gridSplit.available
      : options.capabilities.modes[mode].available,
  );
}

/** 对话框主体的四种状态；`undefined` 表示能力还在加载。 */
export type RefineViewState =
  | { kind: "loading" }
  | { kind: "source_unavailable"; reason: string }
  | { kind: "no_capable_model" }
  | { kind: "ready"; modes: RefineDialogMode[] };

export function refineViewState(options: RefineOptions | undefined): RefineViewState {
  if (!options) return { kind: "loading" };
  if (!options.source.ready) {
    return {
      kind: "source_unavailable",
      reason: options.source.reason ?? "refine_source_not_ready",
    };
  }
  const modes = availableRefineModes(options);
  return modes.length === 0 ? { kind: "no_capable_model" } : { kind: "ready", modes };
}

/** 主按钮文案键：每个模式都带宾语（生成什么 / 切分并回填几格）。 */
export function refineSubmitLabelKey(
  mode: RefineDialogMode,
): "refineSubmitInpaint" | "refineSubmitMarkEdit" | "refineSubmitRelight" | "gridSplitSubmit" {
  switch (mode) {
    case "inpaint":
      return "refineSubmitInpaint";
    case "mark_edit":
      return "refineSubmitMarkEdit";
    case "view_relight":
      return "refineSubmitRelight";
    case "grid_split":
      return "gridSplitSubmit";
  }
}

/** 标记重绘与光影重生成由模型整图重出，必须提前说明；局部重绘按蒙版合成回原图，不需要。 */
export function needsWholeImageNote(mode: RefineDialogMode): boolean {
  return mode === "mark_edit" || mode === "view_relight";
}

/** 提交判据所需的表单事实。 */
export interface RefineSubmitFacts {
  prompt: string;
  instruction: string;
  /** 蒙版上是否画过笔迹。 */
  hasMask: boolean;
  /** 已指派目标的宫格格数。 */
  gridAssigned: number;
  submitting: boolean;
}

export function canSubmitRefine(mode: RefineDialogMode, facts: RefineSubmitFacts): boolean {
  if (facts.submitting) return false;
  switch (mode) {
    case "inpaint":
      return facts.prompt.trim().length > 0 && facts.hasMask;
    case "mark_edit":
      return facts.instruction.trim().length > 0;
    case "view_relight":
      return true;
    case "grid_split":
      return facts.gridAssigned > 0;
  }
}

/** 精修受理请求的 `spec`；与服务端 `RefineSpecSchema` 同形，严格对象不允许跨模式字段。 */
export type RefineSpecBody =
  | { mode: "inpaint"; prompt: string; featherPx: number; model: string | null }
  | { mode: "mark_edit"; instruction: string; model: string | null }
  | { mode: "view_relight"; lighting: LightingSpec; model: string | null };

export function buildRefineSpec(
  mode: Exclude<RefineDialogMode, "grid_split">,
  fields: {
    prompt: string;
    instruction: string;
    featherPx: number;
    lighting: LightingSpec;
    model: string | null;
  },
): RefineSpecBody {
  switch (mode) {
    case "inpaint":
      return {
        mode,
        prompt: fields.prompt.trim(),
        featherPx: fields.featherPx,
        model: fields.model,
      };
    case "mark_edit":
      return { mode, instruction: fields.instruction.trim(), model: fields.model };
    case "view_relight":
      return { mode, lighting: fields.lighting, model: fields.model };
  }
}

/**
 * 把画布的 RGBA 像素转成蒙版：有笔迹（alpha > 0）处纯白，其余纯黑，全部不透明。
 * 白 = 编辑区，与服务端 `binarizeMask` 的约定一致；半透明边缘也算笔迹，羽化由服务端负责。
 */
export function maskAlphaToGray(rgba: Uint8ClampedArray): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const value = (rgba[i + 3] ?? 0) > 0 ? 255 : 0;
    out[i] = value;
    out[i + 1] = value;
    out[i + 2] = value;
    out[i + 3] = 255;
  }
  return out;
}

/** 指针位置换算成原图像素坐标，并夹在 [0, 宽/高] 内；显示缩放不影响导出尺寸。 */
export function pointerToImagePoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  imageWidth: number,
  imageHeight: number,
): { x: number; y: number } {
  const scaleX = rect.width > 0 ? imageWidth / rect.width : 1;
  const scaleY = rect.height > 0 ? imageHeight / rect.height : 1;
  const x = Math.min(imageWidth, Math.max(0, Math.round((clientX - rect.left) * scaleX)));
  const y = Math.min(imageHeight, Math.max(0, Math.round((clientY - rect.top) * scaleY)));
  return { x, y };
}

/** 选预设：把预设字段整体填入，`preset` 记为所选名。 */
export function lightingWithPreset(preset: Exclude<LightingPreset, "custom">): LightingSpec {
  const fields = LIGHTING_PRESETS[preset];
  return {
    version: 1,
    preset,
    key: { ...fields.key },
    rim: fields.rim ? { ...fields.rim } : null,
    colorTempK: fields.colorTempK,
    contrast: fields.contrast,
  };
}

/** 手调任一字段：预设标签随即变 `custom`，其余字段保持。 */
export function lightingWithEdit(
  current: LightingSpec,
  patch: Partial<Omit<LightingSpec, "version" | "preset">>,
): LightingSpec {
  return { ...current, ...patch, preset: "custom" };
}

/** 宫格预设的完整版式（边距 / 分隔线 / 内缩默认 0）。 */
export function defaultGridLayout(preset: keyof typeof GRID_PRESETS): GridLayout {
  const { rows, cols } = GRID_PRESETS[preset];
  return {
    rows,
    cols,
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
    gutter: { x: 0, y: 0 },
    insetPx: 0,
  };
}

/** 一个格子的指派表单：`destination` 是选择器取值（空串 = 不切这一格）。 */
export interface GridAssignmentDraft {
  destination: string;
  newName: string;
  adopt: boolean;
}

/** 格子键：`行:列`。 */
export function gridCellKey(row: number, col: number): string {
  return `${row}:${col}`;
}

type GridSplitDestination =
  | { kind: "asset" | "derived_asset" | "storyboard"; id: string }
  | {
      kind: "new_derived";
      baseAssetId: string;
      derivedKind: "pose" | "expression";
      name: string;
    };

/**
 * 把指派表单解析成路由的 destination；无法成立（空选择、新建缺名称或缺基础资产、未知取值）返回 null。
 * 不自动猜测目标：没选就是没选。
 */
export function resolveGridDestination(
  draft: GridAssignmentDraft,
  baseAssetId: string | null,
): GridSplitDestination | null {
  const value = draft.destination;
  if (value.startsWith("new:")) {
    const derivedKind = value.slice(4);
    const name = draft.newName.trim();
    if ((derivedKind !== "pose" && derivedKind !== "expression") || !name || !baseAssetId) {
      return null;
    }
    return { kind: "new_derived", baseAssetId, derivedKind, name };
  }
  const separator = value.indexOf(":");
  if (separator < 0) return null;
  const kind = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if ((kind === "asset" || kind === "derived_asset" || kind === "storyboard") && id) {
    return { kind, id };
  }
  return null;
}

/** grid-split 路由请求体：只带已成立的指派，格子按行优先排序。 */
export function buildGridSplitBody(
  layout: GridLayout,
  drafts: Record<string, GridAssignmentDraft>,
  baseAssetId: string | null,
) {
  const assignments = Object.entries(drafts)
    .flatMap(([key, draft]) => {
      const destination = resolveGridDestination(draft, baseAssetId);
      if (!destination) return [];
      const [row = 0, col = 0] = key.split(":").map(Number);
      return [{ cell: { row, col }, destination, adopt: draft.adopt }];
    })
    .sort((a, b) => a.cell.row - b.cell.row || a.cell.col - b.cell.col);
  return { layout, assignments };
}

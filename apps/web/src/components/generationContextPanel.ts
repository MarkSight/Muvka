/**
 * 生成上下文面板的视图模型：把「钉住的卡片 + MEM 上下文 + 选区范围」整理成面板直接可渲染的三段状态。
 * 纯函数，无请求、无 React。
 *
 * 边界：钉住卡片的取数、MEM 的判定与选区识别都在上游 owner；这里只做入参到视图的映射与降级（缺数据 →
 * `unavailable`，有数据但为空 → `empty`）。`resolveGenerationContext` 目前只被单元测试调用，生产链路由
 * 上游自己组出 `GenerationContextView`。
 */

/** 选区字符数阈值：不超过它算短选区，仍把章节摘要纳入改写范围；超过则边界只覆盖选区。
 * 阈值 600 的来源未核实（设计文档里没检索到，当前由单元测试锁定取值）。 */
export const CONTEXT_BOUNDARY_SHORT_SELECTION_CHARS = 600;

/** 一张钉住的上下文卡片（事件、设定等）；`label` 直接显示，不做截断。 */
export interface PinnedCard {
  id: string;
  kind: string;
  label: string;
}

/** MEM 上下文的读取形状；三类条目按 decisions → pins → archiveHits 的顺序平铺展示。 */
export interface MemContextUsage {
  decisions: readonly unknown[];
  pins: readonly unknown[];
  archiveHits: readonly unknown[];
}

/**
 * 一段上下文的三态：`unavailable`（拿不到，界面提示不可用）、`empty`（拿到了但没有条目）、
 * `ok`（有条目）。`empty` 与 `unavailable` 必须分开——前者是正常的空，后者是取数失败。
 */
export type ContextGroup<T> =
  | { status: "unavailable" }
  | { status: "empty"; items: T[] }
  | { status: "ok"; items: T[] };

/** 面板一次渲染所需的完整视图。 */
export interface GenerationContextView {
  mem: ContextGroup<unknown>;
  pinnedCards: ContextGroup<PinnedCard>;
  /** 默认改写边界（是否带上章节摘要），用户可在面板里改开关。 */
  defaultBoundary: {
    includesChapterSummary: boolean;
  };
}

/** 视图模型的入参；`memContext` 缺失或显式 `"unavailable"` 都表示拿不到。 */
export interface GenerationContextInput {
  pinnedCards: PinnedCard[];
  memContext?: MemContextUsage | "unavailable";
  selectionScope?: "word" | "sentence" | "paragraph" | "none";
  selectionChars?: number;
}

/**
 * 是否默认把章节摘要纳入改写范围。
 *
 * 没有选区或未识别出范围时包含摘要；有选区时只有「短选区」（字符数不超过阈值，或字符数未知）才包含——
 * 长选区本身就是完整的改写目标，再带摘要会越界。
 */
function resolveDefaultBoundary(
  selectionScope: GenerationContextInput["selectionScope"],
  selectionChars: number | undefined,
) {
  if (selectionScope === "none" || selectionScope === undefined) {
    return { includesChapterSummary: true };
  }

  return {
    includesChapterSummary:
      selectionChars === undefined ||
      !Number.isFinite(selectionChars) ||
      selectionChars <= CONTEXT_BOUNDARY_SHORT_SELECTION_CHARS,
  };
}

/** 把 MEM 上下文归成三态：拿不到、拿到但空、有条目；条目按 decisions → pins → archiveHits 平铺。 */
function resolveMemGroup(memContext: GenerationContextInput["memContext"]): ContextGroup<unknown> {
  if (!memContext || memContext === "unavailable") {
    return { status: "unavailable" };
  }

  const items = [...memContext.decisions, ...memContext.pins, ...memContext.archiveHits];
  return items.length === 0 ? { status: "empty", items } : { status: "ok", items };
}

/**
 * 组装面板视图。
 *
 * 钉住卡片总是 `ok`（数组可能为空，空由面板自己显示占位），MEM 走三态判定，边界开关按选区长度决定。
 * 入参不会被修改：卡片数组会复制一份，避免调用方之后改数组影响已渲染的视图。
 */
export function resolveGenerationContext(input: GenerationContextInput): GenerationContextView {
  return {
    mem: resolveMemGroup(input.memContext),
    pinnedCards: { status: "ok", items: [...input.pinnedCards] },
    defaultBoundary: resolveDefaultBoundary(input.selectionScope, input.selectionChars),
  };
}

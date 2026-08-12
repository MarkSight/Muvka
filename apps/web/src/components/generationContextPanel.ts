export const CONTEXT_BOUNDARY_SHORT_SELECTION_CHARS = 600;

export interface PinnedCard {
  id: string;
  kind: string;
  label: string;
}

export interface MemContextUsage {
  decisions: readonly unknown[];
  pins: readonly unknown[];
  archiveHits: readonly unknown[];
}

export type ContextGroup<T> =
  | { status: "unavailable" }
  | { status: "empty"; items: T[] }
  | { status: "ok"; items: T[] };

export interface GenerationContextView {
  mem: ContextGroup<unknown>;
  pinnedCards: ContextGroup<PinnedCard>;
  defaultBoundary: {
    includesChapterSummary: boolean;
  };
}

export interface GenerationContextInput {
  pinnedCards: PinnedCard[];
  memContext?: MemContextUsage | "unavailable";
  selectionScope?: "word" | "sentence" | "paragraph" | "none";
  selectionChars?: number;
}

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

function resolveMemGroup(memContext: GenerationContextInput["memContext"]): ContextGroup<unknown> {
  if (!memContext || memContext === "unavailable") {
    return { status: "unavailable" };
  }

  const items = [...memContext.decisions, ...memContext.pins, ...memContext.archiveHits];
  return items.length === 0 ? { status: "empty", items } : { status: "ok", items };
}

export function resolveGenerationContext(input: GenerationContextInput): GenerationContextView {
  return {
    mem: resolveMemGroup(input.memContext),
    pinnedCards: { status: "ok", items: [...input.pinnedCards] },
    defaultBoundary: resolveDefaultBoundary(input.selectionScope, input.selectionChars),
  };
}

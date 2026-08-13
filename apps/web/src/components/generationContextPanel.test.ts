import { describe, expect, it } from "vitest";
import {
  CONTEXT_BOUNDARY_SHORT_SELECTION_CHARS,
  type MemContextUsage,
  type PinnedCard,
  resolveGenerationContext,
} from "./generationContextPanel";

const pinnedCards: PinnedCard[] = [{ id: "pin-1", kind: "event", label: "A pinned event" }];

function memContext(overrides: Partial<MemContextUsage> = {}): MemContextUsage {
  return {
    decisions: [],
    pins: [],
    archiveHits: [],
    ...overrides,
  };
}

describe("resolveGenerationContext", () => {
  it("marks missing MEM context as unavailable", () => {
    expect(resolveGenerationContext({ pinnedCards }).mem).toEqual({ status: "unavailable" });
  });

  it("marks explicitly unavailable MEM context as unavailable", () => {
    expect(resolveGenerationContext({ pinnedCards, memContext: "unavailable" }).mem).toEqual({
      status: "unavailable",
    });
  });

  it("keeps an exposed but empty MEM context distinct from unavailable", () => {
    expect(resolveGenerationContext({ pinnedCards, memContext: memContext() }).mem).toEqual({
      status: "empty",
      items: [],
    });
  });

  it("flattens exposed MEM decisions, pins, and archive hits in source order", () => {
    const decisions = [{ id: "decision-1" }];
    const pins = [{ id: "mem-pin-1" }];
    const archiveHits = [{ id: "archive-1" }];

    expect(
      resolveGenerationContext({
        pinnedCards,
        memContext: memContext({ decisions, pins, archiveHits }),
      }).mem,
    ).toEqual({ status: "ok", items: [...decisions, ...pins, ...archiveHits] });
  });

  it("keeps the pinned-card group available when it has no cards", () => {
    expect(resolveGenerationContext({ pinnedCards: [] }).pinnedCards).toEqual({
      status: "ok",
      items: [],
    });
  });

  it("preserves pinned cards as a separate available source", () => {
    expect(resolveGenerationContext({ pinnedCards }).pinnedCards).toEqual({
      status: "ok",
      items: pinnedCards,
    });
  });

  it("includes the chapter summary at the short-selection boundary", () => {
    expect(
      resolveGenerationContext({
        pinnedCards,
        selectionScope: "sentence",
        selectionChars: CONTEXT_BOUNDARY_SHORT_SELECTION_CHARS,
      }).defaultBoundary,
    ).toEqual({ includesChapterSummary: true });
  });

  it("excludes the chapter summary beyond the short-selection boundary", () => {
    expect(
      resolveGenerationContext({
        pinnedCards,
        selectionScope: "paragraph",
        selectionChars: CONTEXT_BOUNDARY_SHORT_SELECTION_CHARS + 1,
      }).defaultBoundary,
    ).toEqual({ includesChapterSummary: false });
  });

  it("includes the chapter summary for an unscoped generation", () => {
    expect(
      resolveGenerationContext({ pinnedCards, selectionScope: "none" }).defaultBoundary,
    ).toEqual({ includesChapterSummary: true });
  });

  it("does not mutate the pinned-card input", () => {
    const input = [...pinnedCards];
    const output = resolveGenerationContext({ pinnedCards: input });

    expect(output.pinnedCards).not.toBe(input);
    expect(input).toEqual(pinnedCards);
  });
});

import { describe, expect, it, vi } from "vitest";
import { CanvasCheckpointSaver, CanvasCommandStack } from "./canvasCommandStack";

type State = {
  positions: Record<string, { x: number; y: number }>;
  viewport: { x: number; y: number; scale: number };
  selection: string[];
};

const initial: State = {
  positions: { "sb:1": { x: 0, y: 0 } },
  viewport: { x: 0, y: 0, scale: 1 },
  selection: [],
};

describe("canvas revision integration", () => {
  it("undoes and redoes positions, viewport, and selection while bounding history", () => {
    const stack = new CanvasCommandStack(initial, 2);
    const moved = { ...initial, positions: { "sb:1": { x: 20, y: 30 } } };
    const viewed = { ...moved, viewport: { x: 10, y: 15, scale: 1.2 } };
    const selected = { ...viewed, selection: ["sb:1"] };
    stack.record({ before: initial, after: moved });
    stack.record({ before: moved, after: viewed });
    stack.record({ before: viewed, after: selected });

    expect(stack.undo()).toEqual(viewed);
    expect(stack.undo()).toEqual(moved);
    expect(stack.undo()).toBeNull();
    expect(stack.redo()).toEqual(viewed);
    expect(stack.redo()).toEqual(selected);
  });

  it("merges consecutive drags of the same node group into one command", () => {
    const stack = new CanvasCommandStack(initial);
    const first = { ...initial, positions: { "sb:1": { x: 10, y: 10 } } };
    const second = { ...initial, positions: { "sb:1": { x: 30, y: 40 } } };
    stack.record({ before: initial, after: first, mergeKey: "positions:sb:1" });
    stack.record({ before: first, after: second, mergeKey: "positions:sb:1" });

    expect(stack.undo()).toEqual(initial);
    expect(stack.redo()).toEqual(second);
  });

  it("accepts a successful save checkpoint and rejects a failed latest save without stack pollution", async () => {
    const stack = new CanvasCommandStack(initial);
    const moved = { ...initial, positions: { "sb:1": { x: 10, y: 10 } } };
    const failed = { ...moved, positions: { "sb:1": { x: 50, y: 50 } } };
    stack.record({ before: initial, after: moved });
    const rejected = vi.fn();
    const save = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("save"));
    const saver = new CanvasCheckpointSaver(stack, save, rejected);
    await saver.enqueue(moved);
    stack.record({ before: moved, after: failed });
    await saver.enqueue(failed);

    expect(rejected).toHaveBeenCalledWith(moved);
    expect(stack.redo()).toBeNull();
    expect(stack.undo()).toEqual(initial);
  });

  it("keeps newer queued state when an older write fails", async () => {
    const stack = new CanvasCommandStack(initial);
    const first = { ...initial, viewport: { x: 1, y: 2, scale: 1 } };
    const second = { ...initial, viewport: { x: 3, y: 4, scale: 1 } };
    stack.record({ before: initial, after: first });
    const rejected = vi.fn();
    const save = vi.fn().mockRejectedValueOnce(new Error("old")).mockResolvedValueOnce(undefined);
    const saver = new CanvasCheckpointSaver(stack, save, rejected);
    const oldWrite = saver.enqueue(first);
    stack.record({ before: first, after: second });
    const newWrite = saver.enqueue(second);
    await Promise.all([oldWrite, newWrite]);

    expect(rejected).not.toHaveBeenCalled();
    expect(stack.undo()).toEqual(first);
  });

  it.each(["graph", "waterfall"] as const)(
    "applies the same reversible local-state contract in %s view",
    (viewMode) => {
      const stack = new CanvasCommandStack(initial);
      const after = {
        ...initial,
        positions: { "sb:1": { x: viewMode === "graph" ? 12 : 24, y: 8 } },
        selection: ["sb:1"],
      };
      stack.record({ before: initial, after, mergeKey: `positions:${viewMode}:sb:1` });

      expect(stack.undo()).toEqual(initial);
      expect(stack.redo()).toEqual(after);
    },
  );
});

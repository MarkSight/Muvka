import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CanvasCheckpointSaver, CanvasCommandStack } from "./canvasCommandStack";

/*
 * Regression: the canvas page threw `TypeError: Illegal invocation` on mount
 * (InfiniteCanvas's mount effect calls `history.reset(...)`), so the whole
 * canvas - both the waterfall and the relation-graph view - rendered as a
 * crashed tree in a real browser.
 *
 * Cause: the clone function was held as an instance property and invoked as
 * `this.clone(state)`. Its default is the global `structuredClone`, a WebIDL
 * operation that rejects any receiver other than the global object. Node's
 * implementation has no receiver check, which is exactly why every existing
 * unit test passed while the browser crashed - so the guard below has to
 * emulate the browser's check rather than call `structuredClone` directly.
 */

/** Stands in for a WebIDL operation: refuses to run as somebody's method. */
function browserLikeClone<T>(this: unknown, state: T): T {
  if (this !== undefined && this !== globalThis) {
    throw new TypeError("Illegal invocation");
  }
  return structuredClone(state);
}

type State = { positions: Record<string, { x: number; y: number }> };
const initial: State = { positions: { a: { x: 0, y: 0 } } };
const moved: State = { positions: { a: { x: 10, y: 4 } } };

function stack() {
  return new CanvasCommandStack<State>(initial, 80, browserLikeClone);
}

describe("canvas history never calls its clone as a method", () => {
  it("survives construction and reset (the mount path that crashed)", () => {
    const history = stack();
    expect(() => history.reset(initial)).not.toThrow();
  });

  it("survives record, undo and redo", () => {
    const history = stack();
    expect(() => history.record({ before: initial, after: moved })).not.toThrow();
    expect(history.undo()).toEqual(initial);
    expect(history.redo()).toEqual(moved);
  });

  it("survives the checkpoint paths used by layout persistence", () => {
    const history = stack();
    history.record({ before: initial, after: moved });
    const checkpoint = history.createCheckpoint(moved);
    expect(() => history.acceptCheckpoint(moved)).not.toThrow();
    expect(() => history.acceptCheckpointCandidate(checkpoint)).not.toThrow();
    expect(history.rejectPending()).toEqual(moved);
  });

  it("keeps the default clone out of method position in the source", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./canvasCommandStack.ts", import.meta.url)),
      "utf8",
    );
    expect(source).not.toContain("this.clone(");
    expect(source).toContain("this.cloneState = (state) => clone(state);");
  });
});

describe("canvas history behaviour", () => {
  it("clones so callers cannot mutate recorded history", () => {
    const history = stack();
    const before = { positions: { a: { x: 1, y: 1 } } };
    history.record({ before, after: moved });
    before.positions.a.x = 999;
    expect(history.undo()).toEqual({ positions: { a: { x: 1, y: 1 } } });
  });

  it("merges consecutive commands that share a merge key", () => {
    const history = stack();
    history.record({ before: initial, after: moved, mergeKey: "drag:a" });
    history.record({
      before: moved,
      after: { positions: { a: { x: 20, y: 8 } } },
      mergeKey: "drag:a",
    });
    expect(history.undo()).toEqual(initial);
    expect(history.canUndo).toBe(false);
  });

  it("rejects a non-positive history limit", () => {
    expect(() => new CanvasCommandStack<State>(initial, 0)).toThrow(RangeError);
  });

  it("restores the last accepted checkpoint when a save is rejected", async () => {
    const history = stack();
    const rejected: State[] = [];
    const saver = new CanvasCheckpointSaver<State>(
      history,
      async () => {
        throw new Error("409");
      },
      (state) => rejected.push(state),
    );
    history.record({ before: initial, after: moved });
    await saver.enqueue(moved);
    expect(rejected).toEqual([initial]);
  });
});

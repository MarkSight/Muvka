/**
 * 画布历史栈的回归守卫：克隆函数不得以方法形式调用，否则真实浏览器里抛 `TypeError: Illegal invocation`。
 *
 * 原始失败（2026-08-31）：画布挂载时 `history.reset(...)` 触发该错误，瀑布与关系图两个视图整棵子树崩溃成
 * 空白页；见 `docs/fixlog/20260831-画布页浏览器崩溃structuredClone接收者.md`。
 * 为什么必须造假克隆：默认克隆是全局 `structuredClone`，它是 WebIDL 操作，拒绝除全局对象以外的任何接收者；
 * Node 实现不做这层检查，所以旧单测全绿而浏览器崩。`browserLikeClone` 复刻浏览器的接收者检查，不要换成直接
 * 调用 `structuredClone`。
 * 为什么还要源码断言：运行时用例只能证明此刻不抛；最后一条盯住 `this.clone(` 不再出现、克隆改成箭头函数属性，
 * 防止改回方法调用。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CanvasCheckpointSaver, CanvasCommandStack } from "./canvasCommandStack";

/** 顶替 WebIDL 操作：被当作某个对象的方法调用就拒绝执行。 */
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

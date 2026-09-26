/**
 * Agent 会话运行时（`createAgentTurnRegistry`）的契约回归：活动 turn 的隔离与生命周期。
 *
 * 守护的契约：
 *   1. 活动 turn 按 `projectId + sessionId` 隔离，同项目不同会话互不打断；
 *   2. 已有活动 turn 时 `beginIfIdle` 返回 null，批准后的续跑踢不掉正在执行的 turn；
 *   3. `attach` 返回活引用（续传流靠它继续追加事件），`snapshot` 返回分离副本；
 *   4. `finish` 只认持有该 turn 的 controller，过期 controller 清不掉新 turn。
 *
 * 纯内存注册表，不依赖数据库或时钟；等待语义用显式 promise 控制，不靠 sleep。
 */
import { describe, expect, it } from "vitest";
import { createAgentTurnRegistry } from "./agentConversationRuntime";

describe("agent conversation runtime contract", () => {
  it("keeps active turns isolated by conversation session, not only project", async () => {
    const registry = createAgentTurnRegistry();
    const first = new AbortController();
    const second = new AbortController();

    registry.begin({ projectId: "p1", sessionId: "s1", controller: first });
    registry.begin({ projectId: "p1", sessionId: "s2", controller: second });

    expect(first.signal.aborted).toBe(false);
    expect(second.signal.aborted).toBe(false);

    registry.begin({ projectId: "p1", sessionId: "s1", controller: new AbortController() });

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });

  it("does not abort an active turn when an approval continuation races", () => {
    const registry = createAgentTurnRegistry();
    const active = new AbortController();
    const contender = new AbortController();

    registry.begin({ projectId: "p1", sessionId: "s1", controller: active });
    const continuation = registry.beginIfIdle({
      projectId: "p1",
      sessionId: "s1",
      controller: contender,
    });

    expect(continuation).toBeNull();
    expect(active.signal.aborted).toBe(false);
    expect(contender.signal.aborted).toBe(false);
  });

  it("attach exposes the live, growing event buffer for re-attaching clients", () => {
    const registry = createAgentTurnRegistry();
    registry.begin({ projectId: "p1", sessionId: "s1", controller: new AbortController() });

    const turn = registry.attach("p1", "s1");
    expect(turn).not.toBeNull();
    expect(turn?.events).toEqual([]);

    // attach 之后记录的事件必须出现在同一个 buffer 引用上：续传流就是靠这个接着追新事件。
    registry.record("p1", "s1", { type: "assistant_delta", text: "hi" });
    expect(turn?.events).toEqual([{ type: "assistant_delta", text: "hi" }]);
  });

  it("attach returns null when no turn is active for the session", () => {
    const registry = createAgentTurnRegistry();
    expect(registry.attach("p1", "missing")).toBeNull();
  });

  it("snapshot returns a detached copy that does not mutate with later events", () => {
    const registry = createAgentTurnRegistry();
    registry.begin({ projectId: "p1", sessionId: "s1", controller: new AbortController() });
    registry.record("p1", "s1", { type: "assistant_delta", text: "a" });

    const snap = registry.snapshot("p1", "s1");
    registry.record("p1", "s1", { type: "assistant_delta", text: "b" });

    expect(snap?.events).toEqual([{ type: "assistant_delta", text: "a" }]);
  });

  it("finish only clears the turn when the owning controller still holds it", () => {
    const registry = createAgentTurnRegistry();
    const owner = new AbortController();
    registry.begin({ projectId: "p1", sessionId: "s1", controller: owner });

    // 过期的 controller（例如已被顶替的 turn）不能删掉新的 turn。
    registry.finish("p1", "s1", new AbortController());
    expect(registry.attach("p1", "s1")).not.toBeNull();

    registry.finish("p1", "s1", owner);
    expect(registry.attach("p1", "s1")).toBeNull();
  });

  it("cancels and waits for exactly one conversation before destructive lifecycle work", async () => {
    const registry = createAgentTurnRegistry();
    const first = new AbortController();
    const second = new AbortController();
    let settleFirst!: () => void;
    const firstSettled = new Promise<void>((resolve) => {
      settleFirst = resolve;
    });

    registry.begin({
      projectId: "p1",
      sessionId: "s1",
      controller: first,
      settled: firstSettled,
    });
    registry.begin({ projectId: "p1", sessionId: "s2", controller: second });

    let completed = false;
    const cancellation = registry.cancelAndWait("p1", "s1").then(() => {
      completed = true;
    });
    await Promise.resolve();

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(completed).toBe(false);

    settleFirst();
    await cancellation;
    expect(completed).toBe(true);
  });
});

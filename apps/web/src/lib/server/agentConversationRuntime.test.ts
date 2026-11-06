/**
 * Agent 会话运行时（`createAgentTurnRegistry`）的契约回归：租约式准入、活动 turn 的隔离与生命周期。
 *
 * 守护的契约：
 *   1. 活动 turn 按 `projectId + sessionId` 隔离，同项目不同会话互不打断；
 *   2. 已有活动 turn 时 `acquire` 返回 null 且不 abort 别人的 turn——任何入口都顶不掉正在跑的轮次；
 *   3. `attach` 返回活引用（续传流靠它继续追加事件），`snapshot` 返回分离副本；
 *   4. `finish` / `release` 只认持有该 turn 的 controller，过期租约清不掉新 turn，`release` 幂等；
 *   5. `setPhase` 只认登记在案的 controller，没有活动轮次时是空操作；
 *   6. 同毫秒连开两轮（续跑紧接上一轮）时 `turnId` 仍然唯一。
 *
 * 纯内存注册表，不依赖数据库或时钟；等待语义用显式 promise 控制，不靠 sleep。
 */
import { describe, expect, it } from "vitest";
import { createAgentTurnRegistry } from "./agentConversationRuntime";

describe("agent conversation runtime contract", () => {
  it("keeps active turns isolated by conversation session, not only project", () => {
    const registry = createAgentTurnRegistry();
    const first = registry.acquire("p1", "s1");
    const second = registry.acquire("p1", "s2");

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first?.controller.signal.aborted).toBe(false);
    expect(second?.controller.signal.aborted).toBe(false);
    // 同会话再要租约：拿不到，也不动已有轮次
    expect(registry.acquire("p1", "s1")).toBeNull();
    expect(first?.controller.signal.aborted).toBe(false);
    expect(second?.controller.signal.aborted).toBe(false);
  });

  it("never aborts the active turn when another entry races for the same session", () => {
    const registry = createAgentTurnRegistry();
    const active = registry.acquire("p1", "s1");
    const contender = registry.acquire("p1", "s1");

    expect(contender).toBeNull();
    expect(active?.controller.signal.aborted).toBe(false);
    expect(registry.snapshot("p1", "s1")?.controller).toBe(active?.controller);
  });

  it("gives each lease a turn id derived from the session and start time", () => {
    const registry = createAgentTurnRegistry();
    const lease = registry.acquire("p1", "s1");
    expect(lease?.turnId).toBe(`s1:${lease?.startedAt}`);
  });

  it("keeps turn ids unique even when two turns start within the same millisecond", () => {
    const registry = createAgentTurnRegistry();
    const first = registry.acquire("p1", "s1");
    first?.release();
    const second = registry.acquire("p1", "s1");
    second?.release();
    const third = registry.acquire("p1", "s1");
    expect(new Set([first?.turnId, second?.turnId, third?.turnId]).size).toBe(3);
  });

  it("release finishes the registration and resolves settled, idempotently", async () => {
    const registry = createAgentTurnRegistry();
    const lease = registry.acquire("p1", "s1");
    const settled = registry.attach("p1", "s1")?.settled;
    let resolved = false;
    void settled?.then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    lease?.release();
    await settled;
    expect(resolved).toBe(true);
    expect(registry.attach("p1", "s1")).toBeNull();

    // 新一轮已经登记后，旧租约再次 release 不得删掉后来者
    const next = registry.acquire("p1", "s1");
    lease?.release();
    expect(registry.attach("p1", "s1")).not.toBeNull();
    next?.release();
  });

  it("attach exposes the live, growing event buffer for re-attaching clients", () => {
    const registry = createAgentTurnRegistry();
    registry.acquire("p1", "s1");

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
    registry.acquire("p1", "s1");
    registry.record("p1", "s1", { type: "assistant_delta", text: "a" });

    const snap = registry.snapshot("p1", "s1");
    registry.record("p1", "s1", { type: "assistant_delta", text: "b" });

    expect(snap?.events).toEqual([{ type: "assistant_delta", text: "a" }]);
  });

  it("finish only clears the turn when the owning controller still holds it", () => {
    const registry = createAgentTurnRegistry();
    const owner = registry.acquire("p1", "s1");

    // 过期的 controller 不能删掉当前的 turn。
    registry.finish("p1", "s1", new AbortController());
    expect(registry.attach("p1", "s1")).not.toBeNull();

    registry.finish("p1", "s1", owner?.controller as AbortController);
    expect(registry.attach("p1", "s1")).toBeNull();
  });

  it("setPhase only applies for the registered controller and is a no-op without a turn", () => {
    const registry = createAgentTurnRegistry();
    const lease = registry.acquire("p1", "s1");
    expect(registry.snapshot("p1", "s1")?.phase).toBe("running");

    registry.setPhase("p1", "s1", new AbortController(), "compressing");
    expect(registry.snapshot("p1", "s1")?.phase).toBe("running");

    registry.setPhase("p1", "s1", lease?.controller as AbortController, "compressing");
    expect(registry.snapshot("p1", "s1")?.phase).toBe("compressing");
    registry.setPhase("p1", "s1", lease?.controller as AbortController, "running");
    expect(registry.snapshot("p1", "s1")?.phase).toBe("running");

    lease?.release();
    expect(() =>
      registry.setPhase("p1", "s1", lease?.controller as AbortController, "compressing"),
    ).not.toThrow();
    expect(registry.snapshot("p1", "s1")).toBeNull();
  });

  it("cancels and waits for exactly one conversation before destructive lifecycle work", async () => {
    const registry = createAgentTurnRegistry();
    const first = registry.acquire("p1", "s1");
    const second = registry.acquire("p1", "s2");

    let completed = false;
    const cancellation = registry.cancelAndWait("p1", "s1").then(() => {
      completed = true;
    });
    await Promise.resolve();

    expect(first?.controller.signal.aborted).toBe(true);
    expect(second?.controller.signal.aborted).toBe(false);
    expect(completed).toBe(false);

    first?.release();
    await cancellation;
    expect(completed).toBe(true);
  });
});

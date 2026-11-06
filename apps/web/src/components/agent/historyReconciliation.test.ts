import { describe, expect, it } from "vitest";
import { nextTurnReconnect, shouldApplyHistorySnapshot } from "./historyReconciliation";

describe("agent history reconciliation", () => {
  it("does not replace a just-finished local turn with its pre-submit snapshot", () => {
    expect(
      shouldApplyHistorySnapshot({
        localStreaming: false,
        incomingRevision: 10,
        localTurnStartedRevision: 10,
      }),
    ).toBe(false);
  });

  it("accepts a server snapshot newer than the local turn start", () => {
    expect(
      shouldApplyHistorySnapshot({
        localStreaming: false,
        incomingRevision: 11,
        localTurnStartedRevision: 10,
      }),
    ).toBe(true);
  });

  it("never replaces messages while the local stream is open", () => {
    expect(
      shouldApplyHistorySnapshot({
        localStreaming: true,
        incomingRevision: 11,
        localTurnStartedRevision: 10,
      }),
    ).toBe(false);
  });
});

describe("续跑轮次（D-1006）", () => {
  it("本地流结束后，更高 revision 的快照可以覆盖本地消息", () => {
    expect(
      shouldApplyHistorySnapshot({
        localStreaming: false,
        incomingRevision: 12,
        localTurnStartedRevision: 11,
      }),
    ).toBe(true);
  });

  it("远端出现新的 startedAt 时重连一次，同一 startedAt 不重复重连", () => {
    const first = nextTurnReconnect({
      remoteStartedAt: 100,
      localStreaming: false,
      handledStartedAt: null,
    });
    expect(first).toEqual({ reconnect: true, handledStartedAt: 100 });
    expect(
      nextTurnReconnect({ remoteStartedAt: 100, localStreaming: false, handledStartedAt: 100 }),
    ).toEqual({ reconnect: false, handledStartedAt: 100 });
    expect(
      nextTurnReconnect({ remoteStartedAt: 200, localStreaming: false, handledStartedAt: 100 }),
    ).toEqual({ reconnect: true, handledStartedAt: 200 });
  });

  it("本地流开着时把当前远端轮次记为已处理（那是本地自己的轮次）", () => {
    expect(
      nextTurnReconnect({ remoteStartedAt: 100, localStreaming: true, handledStartedAt: null }),
    ).toEqual({ reconnect: false, handledStartedAt: 100 });
  });

  it("空闲时不重连也不改记录", () => {
    expect(
      nextTurnReconnect({ remoteStartedAt: null, localStreaming: false, handledStartedAt: 100 }),
    ).toEqual({ reconnect: false, handledStartedAt: 100 });
  });
});

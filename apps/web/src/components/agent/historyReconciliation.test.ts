import { describe, expect, it } from "vitest";
import { shouldApplyHistorySnapshot } from "./historyReconciliation";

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

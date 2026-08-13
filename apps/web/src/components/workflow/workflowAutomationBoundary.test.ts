import { describe, expect, it } from "vitest";
import { BATCH_EXPAND_SIZE, nextBatchState } from "./useBatchedExpand";

describe("workflow automation boundaries", () => {
  it("uses batches of four and does not show continuation for a complete batch", () => {
    expect(BATCH_EXPAND_SIZE).toBe(4);
    expect(nextBatchState(3, 0)).toEqual({ remaining: 3, nextBatchSize: 3, hasMore: false });
    expect(nextBatchState(4, 0)).toEqual({ remaining: 4, nextBatchSize: 4, hasMore: false });
    expect(nextBatchState(9, 0)).toEqual({ remaining: 9, nextBatchSize: 4, hasMore: true });
    expect(nextBatchState(9, 8)).toEqual({ remaining: 1, nextBatchSize: 1, hasMore: false });
  });

  it("keeps negative progress bounded and leaves fast-track generation out of scope", () => {
    expect(nextBatchState(2, 5)).toEqual({ remaining: 0, nextBatchSize: 0, hasMore: false });
  });
});

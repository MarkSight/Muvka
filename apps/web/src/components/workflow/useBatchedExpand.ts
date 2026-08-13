"use client";

import { useCallback, useMemo } from "react";

export const BATCH_EXPAND_SIZE = 4;

export function nextBatchState(total: number, alreadyDone: number) {
  const remaining = Math.max(0, total - alreadyDone);
  return {
    remaining,
    nextBatchSize: Math.min(BATCH_EXPAND_SIZE, remaining),
    hasMore: remaining > BATCH_EXPAND_SIZE,
  };
}

export function useBatchedExpand({
  total,
  alreadyDone,
  expandNext,
}: {
  total: number;
  alreadyDone: number;
  expandNext: (batchSize: number) => void | Promise<void>;
}) {
  const { remaining, nextBatchSize, hasMore } = nextBatchState(total, alreadyDone);
  const triggerNext = useCallback(() => expandNext(nextBatchSize), [expandNext, nextBatchSize]);
  return useMemo(
    () => ({ remaining, nextBatchSize, hasMore, triggerNext }),
    [hasMore, nextBatchSize, remaining, triggerNext],
  );
}

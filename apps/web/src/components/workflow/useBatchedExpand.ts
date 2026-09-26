"use client";

/**
 * 分批展开的计数规则：每次只放一批，调用方负责把已提交的数量累加回来。
 *
 * 消费方是生产页的分镜图/音频批量生成按钮；本模块不取数据、不发请求。
 * 边界：`hasMore` 表示「本批之外还有剩余」，恰好凑满一批时为 false（`workflowAutomationBoundary.test.ts`
 * 固定了这个边界）；hook 自己不记状态，`alreadyDone` 由调用方维护。
 * 时序：`triggerNext` 把随剩余收缩的 `batchSize` 交给 `expandNext`，最后一批不会超发。
 */
import { useCallback, useMemo } from "react";

/** 每批展开的条数；`workflowAutomationBoundary.test.ts` 断言它等于 4。 */
export const BATCH_EXPAND_SIZE = 4;

/**
 * 由总数与已完成数算出剩余条数、本批大小和是否还有下一批。
 *
 * `alreadyDone` 超过 `total` 时剩余夹到 0（不出现负数），`nextBatchSize` 取剩余与每批上限的较小值。
 */
export function nextBatchState(total: number, alreadyDone: number) {
  const remaining = Math.max(0, total - alreadyDone);
  return {
    remaining,
    nextBatchSize: Math.min(BATCH_EXPAND_SIZE, remaining),
    hasMore: remaining > BATCH_EXPAND_SIZE,
  };
}

/**
 * 把 {@link nextBatchState} 的结果和 `triggerNext` 包成一组值返回给组件。
 *
 * 不持有状态：`alreadyDone` 由调用方在 `expandNext` 被接受后累加（见生产页的 `imageAlreadyDone`），
 * 所以重复点是按剩下的下一批放大。`expandNext` 允许返回 promise，hook 不等它，也不看结果；
 * 返回对象带 `useMemo`，值没变时引用不变。
 */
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

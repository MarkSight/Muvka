import type { TaskType } from "@markartland/shared";

/**
 * 批量操作成本报价的展示层接入点：预算域给出报价服务后，替换这里的实现，保持 `BatchCostQuote` 形状不变。
 *
 * 当前恒返回 `unavailable`。拿不到报价不等于价格为零，调用方要按「未知」显示，不得用 0 顶替。
 */
export type BatchCostQuote =
  /** 全部数量都拿到了价格。 */
  | { state: "quoted"; totalUsd: number; currency: "USD" }
  /** 只有一部分拿到价格：给出已知合计与未知条数。 */
  | { state: "quoted_partial"; knownTotalUsd: number; unknownCount: number; currency: "USD" }
  /** 还没有报价服务，或服务暂时给不出。 */
  | { state: "unavailable" }
  /** 询问报价本身失败；`message` 只用于展示。 */
  | { state: "error"; message: string };

/** 一次批量报价的询问参数。 */
export interface BatchCostQuoteInput {
  projectId: string;
  taskType: TaskType;
  /** 本次要提交的条数，单位：个任务。 */
  count: number;
}

/** 目前恒 resolve `{ state: "unavailable" }`；接入预算域报价服务后在这里实现。 */
export function getBatchCostQuote(_input: BatchCostQuoteInput): Promise<BatchCostQuote> {
  return Promise.resolve({ state: "unavailable" });
}

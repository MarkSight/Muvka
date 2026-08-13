import type { TaskType } from "@markartland/shared";

/**
 * Presentation-layer replacement point for the future budget-domain quote
 * service. Keep this contract stable when that service becomes available.
 */
export type BatchCostQuote =
  | { state: "quoted"; totalUsd: number; currency: "USD" }
  | { state: "quoted_partial"; knownTotalUsd: number; unknownCount: number; currency: "USD" }
  | { state: "unavailable" }
  | { state: "error"; message: string };

export interface BatchCostQuoteInput {
  projectId: string;
  taskType: TaskType;
  count: number;
}

export function getBatchCostQuote(_input: BatchCostQuoteInput): Promise<BatchCostQuote> {
  return Promise.resolve({ state: "unavailable" });
}

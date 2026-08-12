import type { TaskDurationEstimate } from "@/lib/server/taskDurationEstimate";
import { describe, expect, it } from "vitest";
import { formatBatchConfirmMessage } from "./BatchActionSummary";

const durationProject: TaskDurationEstimate = {
  source: "project",
  sampleSize: 4,
  p50Ms: 30_000,
  p90Ms: 90_000,
};

describe("BatchActionSummary", () => {
  it.each([
    [{ state: "quoted", totalUsd: 1.5, currency: "USD" }, "Estimated cost: 1.50 USD"],
    [
      { state: "quoted_partial", knownTotalUsd: 2, unknownCount: 2, currency: "USD" },
      "Partial cost estimate: 2.00 USD",
    ],
    [{ state: "unavailable" }, "Cost unavailable"],
    [{ state: "error", message: "timeout" }, "Cost estimate failed"],
  ] as const)("formats cost state %j", (costQuote, expected) => {
    const message = formatBatchConfirmMessage({ count: 3, costQuote, duration: durationProject });
    expect(message).toContain(expected);
    expect(message).toContain("Tasks: 3");
    expect(message).toContain("Estimated wait: 30s–2m");
  });

  it("does not hide the unknown count for a partial quote", () => {
    const message = formatBatchConfirmMessage({
      count: 4,
      costQuote: { state: "quoted_partial", knownTotalUsd: 4, unknownCount: 2, currency: "USD" },
      duration: durationProject,
    });
    expect(message).toContain("2 unknown");
  });

  it("formats global estimates separately from project estimates", () => {
    const message = formatBatchConfirmMessage({
      count: 1,
      costQuote: { state: "unavailable" },
      duration: { source: "global", sampleSize: 3, p50Ms: 60_000, p90Ms: 120_000 },
    });
    expect(message).toContain("Estimated wait across projects: 1m–2m");
  });

  it("states when history is insufficient instead of using zero", () => {
    const message = formatBatchConfirmMessage({
      count: 2,
      costQuote: { state: "unavailable" },
      duration: { source: "insufficient_data" },
    });
    expect(message).toContain("Not enough data to estimate wait time");
    expect(message).not.toContain("0s");
  });

  it("keeps the selected task count visible when both estimates are unavailable", () => {
    const message = formatBatchConfirmMessage({
      count: 7,
      costQuote: { state: "unavailable" },
      duration: { source: "insufficient_data" },
    });
    expect(message).toContain("Tasks: 7");
    expect(message).toContain("Cost unavailable");
    expect(message).toContain("Not enough data to estimate wait time");
  });

  it("formats a one-minute project estimate without a zero-minute suffix", () => {
    const message = formatBatchConfirmMessage({
      count: 1,
      costQuote: { state: "quoted", totalUsd: 0, currency: "USD" },
      duration: { source: "project", sampleSize: 3, p50Ms: 60_000, p90Ms: 60_000 },
    });
    expect(message).toContain("Estimated wait: 1m");
    expect(message).not.toContain("1m–0m");
  });

  it("accepts custom localized labels without changing the contract", () => {
    const message = formatBatchConfirmMessage(
      {
        count: 2,
        costQuote: { state: "unavailable" },
        duration: { source: "insufficient_data" },
      },
      {
        count: "数量",
        cost: "成本",
        estimatedWait: "等待",
        quoted: "报价 {amount} {currency}",
        quotedPartial: "部分报价 {amount} {currency}",
        unavailable: "暂不可用",
        error: "失败",
        projectWait: "项目等待 {min}–{max}",
        globalWait: "全局等待 {min}–{max}",
        insufficientData: "数据不足",
      },
    );
    expect(message).toContain("数量: 2");
    expect(message).toContain("成本: 暂不可用");
    expect(message).toContain("等待: 数据不足");
  });
});

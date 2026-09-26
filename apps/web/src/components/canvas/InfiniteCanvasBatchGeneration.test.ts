/**
 * 画布批量生成的回归守卫：单项失败仍按顺序提交后续节点，批次无论成败都刷新画布。
 *
 * 为什么混用行为与源码断言：串行、跳过与失败收集是纯逻辑，直接调 `runSelectedGeneration` 断言；「查询失效
 * 挂在哪个回调」是装配事实，读源码文本更直接。
 * 原始失败（2026-09-07）：某次 `await generateOne(node)` 拒绝会直接跳出 `for...of`，后续节点不再提交；失效
 * 挂在 `onSuccess` 上，已成功提交的任务也不刷新。见
 * `docs/fixlog/20260907-无限画布批量生成部分失败.md`。
 * 被扫描文件：`InfiniteCanvas.tsx`，其文件头登记了注释禁区。
 * 守护的契约：按选择顺序串行、跳过缺失与活动节点、收集全部失败；调用方等所有可提交节点处理完再抛出首个失败；
 * 失效用 `onSettled: invalidate`，成功与失败都刷新。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runSelectedGeneration } from "./InfiniteCanvas";

describe("regression: 批量生成单项失败仍提交后续节点（2026-09-07）", () => {
  it("keeps serial order, skips active or missing nodes, and returns failures after every eligible node", async () => {
    const firstFailure = new Error("first request failed");
    const nodes = new Map([
      ["failed", { id: "failed" }],
      ["succeeded", { id: "succeeded" }],
      ["active", { id: "active" }],
    ]);
    const submitted: string[] = [];

    const failures = await runSelectedGeneration(
      ["failed", "missing", "active", "succeeded"],
      nodes,
      (node) => node.id === "active",
      async (node) => {
        submitted.push(node.id);
        if (node.id === "failed") throw firstFailure;
      },
    );

    expect(submitted).toEqual(["failed", "succeeded"]);
    expect(failures).toEqual([firstFailure]);
  });

  it("returns no failures when every eligible node succeeds", async () => {
    const nodes = new Map([["one", { id: "one" }]]);
    const submitted: string[] = [];

    const failures = await runSelectedGeneration(
      ["one"],
      nodes,
      () => false,
      async (node) => {
        submitted.push(node.id);
      },
    );

    expect(submitted).toEqual(["one"]);
    expect(failures).toEqual([]);
  });

  it("invalidates the canvas after both successful and failed batches settle", () => {
    const source = readFileSync(new URL("./InfiniteCanvas.tsx", import.meta.url), "utf8");

    expect(source).toContain("if (failures.length > 0) throw failures[0];");
    expect(source).toContain("onSettled: invalidate,");
  });
});

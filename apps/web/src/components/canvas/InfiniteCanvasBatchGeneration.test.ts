import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runSelectedGeneration } from "./InfiniteCanvas";

// 复盘：docs/fixlog/2026-09-07-无限画布批量生成部分失败.md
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

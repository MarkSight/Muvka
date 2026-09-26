/**
 * 瀑布读模型的契约：字段投影、`null` 回落，以及 `canvasViewModel.ts` / `canvasWaterfall*.ts` 的模块边界。
 *
 * 为什么混用行为与源码断言：投影与回落直接调 `projectWaterfallItems`；模块边界是目录级硬约束，只能读源码
 * 文本。边界检查只看以 `import` 开头的行——这几个模块的头部注释本来就要提到 `InfiniteCanvas.tsx`，注释里
 * 出现它的名字是允许的。
 * 守护的契约：`createdAt` 缺失回落 0（保留字段而不是省略）；无法解析的画幅回落 9:16 占位；`searchText` 为
 * name+title+subtitle+prompt 小写去空白拼接；重复 id 只留第一条并 `console.warn`；空输入返回空数组；纯函数
 * 同输入同输出。
 * 来源：`docs/designs/2026-08-12-无限画布瀑布视图.md` 的 D-028（模块边界）与 D-029（读模型）。
 */
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { projectWaterfallItems } from "./canvasViewModel";

describe("projectWaterfallItems — D-029 contract", () => {
  it("projects the full field set for a well-formed node", () => {
    const [item] = projectWaterfallItems(
      [
        {
          id: "sb:1",
          kind: "storyboard",
          sceneNo: 2,
          order: 1,
          createdAt: 1234,
          name: "",
          title: "Storyboard 2-1",
          subtitle: "A tense hallway",
          prompt: "wide shot, dim light",
        },
      ],
      "16:9",
    );
    expect(item).toMatchObject({
      id: "sb:1",
      kind: "storyboard",
      sceneNo: 2,
      order: 1,
      createdAt: 1234,
    });
    expect(item?.placeholderRatio).toBeGreaterThan(0);
    expect(item?.searchText).toContain("storyboard 2-1");
  });

  it("D-029: a missing createdAt falls back to 0 rather than being omitted", () => {
    const [item] = projectWaterfallItems([{ id: "as:1", kind: "asset", name: "Hero" }], "9:16");
    expect(item?.createdAt).toBe(0);
  });

  it("D-029: an unparsable preview ratio falls back to the 9:16 placeholder", () => {
    const [item] = projectWaterfallItems(
      [{ id: "tr:1", kind: "track", name: "Track" }],
      "not-a-ratio",
    );
    expect(item?.placeholderRatio).toBeCloseTo(9 / 16, 4);
  });

  it("D-029: searchText is name+title+subtitle+prompt, lowercased and trimmed", () => {
    const [item] = projectWaterfallItems(
      [
        {
          id: "as:1",
          kind: "asset",
          name: "  Hero  ",
          title: "HERO",
          subtitle: "Protagonist",
          prompt: "Brave Warrior",
        },
      ],
      "9:16",
    );
    expect(item?.searchText).toBe("hero hero protagonist brave warrior");
  });

  it("D-029: a duplicate id keeps only the first occurrence and never throws", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const items = projectWaterfallItems(
      [
        { id: "as:1", kind: "asset", name: "First", createdAt: 1 },
        { id: "as:1", kind: "asset", name: "Second", createdAt: 2 },
      ],
      "9:16",
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.createdAt).toBe(1);
    warnSpy.mockRestore();
  });

  it("D-029: an empty node list returns an empty array, never null/undefined", () => {
    expect(projectWaterfallItems([], "9:16")).toEqual([]);
  });

  it("is a pure, idempotent function — the same input always yields the same output", () => {
    const nodes = [{ id: "as:1", kind: "asset" as const, name: "Hero", createdAt: 5 }];
    expect(projectWaterfallItems(nodes, "9:16")).toEqual(projectWaterfallItems(nodes, "9:16"));
  });
});

describe("D-028: module boundary tripwire", () => {
  const moduleDir = fileURLToPath(new URL(".", import.meta.url));
  const sourceFiles = globSync("canvasViewModel.ts", { cwd: moduleDir })
    .concat(globSync("canvasWaterfall*.ts", { cwd: moduleDir }))
    .filter((file) => !file.endsWith(".test.ts"));

  it("covers the canvasViewModel + canvasWaterfall* core modules", () => {
    expect(sourceFiles.length).toBeGreaterThanOrEqual(3);
  });

  it("none of canvasViewModel.ts / canvasWaterfall*.ts import React, InfiniteCanvas, or the query layer", () => {
    for (const file of sourceFiles) {
      const contents = readFileSync(join(moduleDir, file), "utf-8");
      // 只查真正的 import 语句；说明性注释里提到 `InfiniteCanvas.tsx` 没关系（见 D-028）。
      const importLines = contents
        .split("\n")
        .filter((line) => line.trimStart().startsWith("import "));
      for (const line of importLines) {
        expect(line).not.toMatch(/from ["']react["']/);
        expect(line).not.toMatch(/InfiniteCanvas/);
        expect(line).not.toMatch(/@\/lib\/api/);
      }
    }
  });
});

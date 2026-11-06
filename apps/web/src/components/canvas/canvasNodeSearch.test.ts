import { describe, expect, it } from "vitest";
import { type CanvasSearchNode, searchCanvasNodes } from "./canvasNodeSearch";

const kindLabel = (kind: string) =>
  ({ asset: "资产", storyboard: "分镜", track: "视频轨", note: "备注" })[kind] ?? kind;

const node = (over: Partial<CanvasSearchNode> & { id: string }): CanvasSearchNode => ({
  kind: "asset",
  name: "",
  title: "",
  prompt: "",
  ...over,
});

const nodes: CanvasSearchNode[] = [
  node({ id: "sb:1", kind: "storyboard", title: "雨夜追逐", index: "3-2", x: 0, y: 0 }),
  node({ id: "as:1", name: "3-2 号道具", title: "3-2 号道具", x: 0, y: 10 }),
  node({ id: "as:2", name: "林晚", title: "林晚", prompt: "穿红色风衣的女孩", x: 5, y: 40 }),
  node({ id: "as:3", name: "林晚的姐姐", title: "林晚的姐姐", x: 1, y: 40 }),
  node({ id: "nt:1", kind: "note", title: "便签", x: 9, y: 90 }),
  node({ id: "tr:5", kind: "track", title: "镜头五", index: "#5", x: 0, y: 200 }),
];

const run = (query: string, notes: Record<string, string> = {}) =>
  searchCanvasNodes(nodes, query, kindLabel, (id) => notes[id]);

describe("searchCanvasNodes", () => {
  it("空查询无结果", () => {
    expect(run("")).toEqual([]);
    expect(run("   ")).toEqual([]);
  });

  it("精确镜号优先于名称前缀；轨序号 #5 与 5 都精确匹配", () => {
    const result = run("3-2");
    expect(result.map((r) => r.nodeId)).toEqual(["sb:1", "as:1"]);
    expect(result[0]).toMatchObject({
      score: 1000,
      index: "3-2",
      kindLabel: "分镜",
      label: "雨夜追逐",
    });
    expect(result[1]?.score).toBe(600);
    expect(run("#5")[0]).toMatchObject({ nodeId: "tr:5", score: 1000 });
    expect(run("5")[0]).toMatchObject({ nodeId: "tr:5", score: 1000 });
  });

  it("名称前缀 > 名称包含 > 种类标签 > 提示词 / 备注正文；同分按 y、x", () => {
    const byName = run("林晚");
    expect(byName.map((r) => [r.nodeId, r.score])).toEqual([
      ["as:3", 600],
      ["as:2", 600],
    ]);
    expect(run("姐姐")[0]).toMatchObject({ nodeId: "as:3", score: 400 });
    expect(run("视频")[0]).toMatchObject({ nodeId: "tr:5", score: 200 });
    expect(run("风衣")[0]).toMatchObject({ nodeId: "as:2", score: 100 });
    expect(run("暗号", { "nt:1": "今晚的暗号是香蕉" })[0]).toMatchObject({
      nodeId: "nt:1",
      score: 100,
    });
  });

  it("匹配前做 NFKC 与小写归一，限制返回条数", () => {
    const wide = [node({ id: "as:9", name: "Hero ＡＢＣ", title: "Hero ＡＢＣ" })];
    expect(searchCanvasNodes(wide, "ｈｅｒｏ abc", kindLabel, () => undefined)[0]).toMatchObject({
      nodeId: "as:9",
      score: 600,
    });
    const many = Array.from({ length: 30 }, (_, i) =>
      node({ id: `as:${i}`, name: `目标${i}`, title: `目标${i}`, y: i }),
    );
    expect(searchCanvasNodes(many, "目标", kindLabel, () => undefined)).toHaveLength(20);
    expect(searchCanvasNodes(many, "目标", kindLabel, () => undefined, 5)).toHaveLength(5);
  });
});

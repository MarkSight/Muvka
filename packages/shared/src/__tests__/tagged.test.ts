/**
 * LLM 输出的标签块解析与 markdown 回退解析守护（`tagged.ts`）。
 *
 * 守护的契约：`<scriptItem name="…">` 这类标签块按出现顺序提取，未闭合的标签返回空而不是
 * 半个块；剧集号从 `EP07` / `ep12` / `第3集` 三种写法都能读出，读不到返回 `null`；
 * 没有标签的 markdown 规划文档按标题切分；回退路径下最后一个标题的正文会一直延伸到消息
 * 结尾，必须把模型结尾的对话式追问（「请问您想继续推进哪个环节？」）剔掉，不能存进骨架
 * （这条漏存由下方带 regression 说明的用例守住）。
 * fixture 的文本是固定字符串，无网络与时钟依赖。
 */
import { describe, expect, it } from "vitest";
import {
  extractTaggedBlocks,
  parseEpisodeNumber,
  parseScriptItems,
  parseTaggedOutputs,
} from "../tagged.js";

describe("extractTaggedBlocks", () => {
  it("extracts content and attributes", () => {
    const text = `before <scriptItem name="作品 EP01：开局">\n# 作品 EP01：开局\n正文\n</scriptItem> after`;
    const blocks = extractTaggedBlocks(text, "scriptItem");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.attrs.name).toBe("作品 EP01：开局");
    expect(blocks[0]?.content).toContain("正文");
  });

  it("extracts multiple blocks in order", () => {
    const text = `<scriptItem name="A">one</scriptItem>\n<scriptItem name="B">two</scriptItem>`;
    const blocks = extractTaggedBlocks(text, "scriptItem");
    expect(blocks.map((b) => b.attrs.name)).toEqual(["A", "B"]);
  });

  it("returns nothing for unterminated tags", () => {
    expect(extractTaggedBlocks("<storySkeleton>partial...", "storySkeleton")).toHaveLength(0);
  });
});

describe("parseEpisodeNumber", () => {
  it("parses EP-style numbers", () => {
    expect(parseEpisodeNumber("作品 EP07：标题")).toBe(7);
    expect(parseEpisodeNumber("Show ep12: title")).toBe(12);
  });
  it("parses Chinese episode markers", () => {
    expect(parseEpisodeNumber("第3集 反转")).toBe(3);
  });
  it("returns null when absent", () => {
    expect(parseEpisodeNumber("no number here")).toBeNull();
  });
});

describe("parseScriptItems", () => {
  it("falls back to the first heading when name is missing", () => {
    const items = parseScriptItems("<scriptItem>\n# 作品 EP02：标题\n正文\n</scriptItem>");
    expect(items[0]?.name).toBe("作品 EP02：标题");
    expect(items[0]?.episode).toBe(2);
  });

  it("unwraps tagged episode payloads so tool writes can recover title and body", () => {
    const items = parseScriptItems(
      [
        '<scriptItem name="烤鸭穿越2050 EP3：第一只烤鸭">',
        "# 烤鸭穿越2050 EP3：第一只烤鸭",
        "正文第一行",
        "</scriptItem>",
      ].join("\n"),
    );

    expect(items[0]).toEqual({
      name: "烤鸭穿越2050 EP3：第一只烤鸭",
      episode: 3,
      content: "# 烤鸭穿越2050 EP3：第一只烤鸭\n正文第一行",
    });
  });
});

describe("parseTaggedOutputs", () => {
  it("captures every known tag from one message", () => {
    const text = [
      "思路说明……",
      "<storySkeleton>骨架内容</storySkeleton>",
      "<adaptationStrategy>策略内容</adaptationStrategy>",
      '<scriptItem name="X EP01：A">EP1 正文</scriptItem>',
      '<scriptItem name="X EP02：B">EP2 正文</scriptItem>',
      '<scriptPlan episode="2">拍摄计划</scriptPlan>',
    ].join("\n");
    const parsed = parseTaggedOutputs(text);
    expect(parsed.storySkeleton).toBe("骨架内容");
    expect(parsed.adaptationStrategy).toBe("策略内容");
    expect(parsed.scriptItems).toHaveLength(2);
    expect(parsed.scriptItems[1]?.episode).toBe(2);
    expect(parsed.scriptPlan?.attrs.episode).toBe("2");
  });

  it("unwraps fenced XML output before capturing production documents", () => {
    const parsed = parseTaggedOutputs(
      ["```xml", '<scriptPlan episode="2">', "拍摄计划正文", "</scriptPlan>", "```"].join("\n"),
    );

    expect(parsed.scriptPlan?.content).toBe("拍摄计划正文");
  });

  it("strips duplicated captured tags from production document content", () => {
    const parsed = parseTaggedOutputs(
      [
        '<scriptPlan episode="2">',
        "<scriptPlan>",
        "拍摄计划正文",
        "</scriptPlan>",
        "</scriptPlan>",
      ].join("\n"),
    );

    expect(parsed.scriptPlan?.content).toBe("拍摄计划正文");
  });

  it("strips markdown cruft before duplicated production document tags", () => {
    const parsed = parseTaggedOutputs(
      [
        '<scriptPlan episode="3">',
        "`**：",
        "",
        "<scriptPlan>",
        "",
        "### 分场汇总表",
        "",
        "| 场次 | 场景名 |",
        "|---|---|",
        "| Sc1 | 地下室 |",
        "",
        "</scriptPlan>",
        "`",
        "</scriptPlan>",
      ].join("\n"),
    );

    expect(parsed.scriptPlan?.content).toBe(
      ["### 分场汇总表", "", "| 场次 | 场景名 |", "|---|---|", "| Sc1 | 地下室 |"].join("\n"),
    );
  });

  it("strips markdown cruft when the captured tag itself is bolded", () => {
    const parsed = parseTaggedOutputs("**<scriptPlan>**：\n### 分场汇总表\n**</scriptPlan>**");

    expect(parsed.scriptPlan?.content).toBe("### 分场汇总表");
  });

  it("is empty for plain text", () => {
    const parsed = parseTaggedOutputs("just a normal chat reply");
    expect(parsed.storySkeleton).toBeNull();
    expect(parsed.scriptItems).toHaveLength(0);
  });

  it("splits untagged markdown planning documents by heading", () => {
    const parsed = parseTaggedOutputs(
      [
        "# 烤鸭穿越2050 - 故事骨架",
        "",
        "骨架正文",
        "",
        "# 烤鸭穿越2050 - 改编策略",
        "",
        "策略正文",
      ].join("\n"),
    );

    expect(parsed.storySkeleton).toBe("# 烤鸭穿越2050 - 故事骨架\n\n骨架正文");
    expect(parsed.adaptationStrategy).toBe("# 烤鸭穿越2050 - 改编策略\n\n策略正文");
  });

  it("不把结尾的对话式追问吞进故事骨架（markdown 回退路径）", () => {
    // 回归背景：最后一个标题的块一路延伸到消息结尾，模型收尾那句
    // 「请问您想继续推进哪个环节？」因此被存进了故事骨架。
    const parsed = parseTaggedOutputs(
      [
        "## 故事骨架",
        "",
        "第一幕：开端……",
        "第三幕：高潮与收束。",
        "",
        "请问您想继续推进哪个环节？",
      ].join("\n"),
    );

    expect(parsed.storySkeleton).toBe("## 故事骨架\n\n第一幕：开端……\n第三幕：高潮与收束。");
    expect(parsed.storySkeleton).not.toContain("请问");
  });

  it("不把结尾的对话式追问吞进带标签的故事骨架", () => {
    const parsed = parseTaggedOutputs(
      "<storySkeleton>骨架正文\n\n接下来您想推进哪个环节？</storySkeleton>",
    );
    expect(parsed.storySkeleton).toBe("骨架正文");
  });
});

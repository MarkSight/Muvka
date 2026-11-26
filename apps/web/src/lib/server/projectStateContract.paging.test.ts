/**
 * 分页读取的纯逻辑契约：`read_project_state` 对可增长列表返回有界页，未显式分页时自动截断。
 *
 * 用源码外的纯函数断言，是因为分页语义是跨入口共享的（Agent 读、骨架读），只能有一个 owner；
 * 这里钉住 offset/limit 解析、自动截断与警告文案的取值，运行期接线由 `agent.ts` / `novelOrdering` 的测试覆盖。
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_STATE_PAGE_ITEMS,
  MAX_SKELETON_STEP_PAGE_CHARS,
  MAX_STATE_PAGE_ITEMS,
  STATE_PAGE_TRUNCATED_WARNING,
  listPageView,
  parseListPageRequest,
  skeletonStepPage,
  summarizeSkeletonWorkspace,
} from "./projectStateContract";

const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `evt_${index}` }));

describe("parseListPageRequest", () => {
  it("未给分页参数时按默认条数自动截断", () => {
    expect(parseListPageRequest({})).toEqual({
      offset: 0,
      limit: DEFAULT_STATE_PAGE_ITEMS,
      explicit: false,
    });
  });

  it("显式 offset 与 limit 原样生效", () => {
    expect(parseListPageRequest({ offset: 20, limit: 5 })).toEqual({
      offset: 20,
      limit: 5,
      explicit: true,
    });
  });

  it("负 offset 与非法 limit 收敛到安全值而不是报错", () => {
    expect(parseListPageRequest({ offset: -3, limit: 0 })).toMatchObject({ offset: 0 });
    expect(parseListPageRequest({ offset: -3, limit: 0 }).limit).toBeGreaterThan(0);
    expect(parseListPageRequest({ offset: "abc", limit: Number.NaN })).toEqual({
      offset: 0,
      limit: DEFAULT_STATE_PAGE_ITEMS,
      explicit: true,
    });
  });

  it("超过上限的 limit 被夹到 MAX_STATE_PAGE_ITEMS", () => {
    expect(parseListPageRequest({ limit: 100_000 }).limit).toBe(MAX_STATE_PAGE_ITEMS);
  });

  it("只给 offset 也算显式分页", () => {
    expect(parseListPageRequest({ offset: 5 }).explicit).toBe(true);
  });
});

describe("listPageView", () => {
  it("整表读但行数超过默认页时自动截断并给出下一页", () => {
    const page = listPageView(rows(DEFAULT_STATE_PAGE_ITEMS + 3), {
      offset: 0,
      limit: DEFAULT_STATE_PAGE_ITEMS,
      explicit: false,
    });
    expect(page.items).toHaveLength(DEFAULT_STATE_PAGE_ITEMS);
    expect(page.total).toBe(DEFAULT_STATE_PAGE_ITEMS + 3);
    expect(page.nextOffset).toBe(DEFAULT_STATE_PAGE_ITEMS);
    expect(page.warning).toBe(STATE_PAGE_TRUNCATED_WARNING);
  });

  it("行数不超过页长时不带 nextOffset 与 warning", () => {
    const page = listPageView(rows(2), { offset: 0, limit: 10, explicit: true });
    expect(page).toMatchObject({ total: 2 });
    expect(page.nextOffset).toBeUndefined();
    expect(page.warning).toBeUndefined();
  });

  it("读到末页时 nextOffset 为 undefined", () => {
    const page = listPageView(rows(12), { offset: 10, limit: 10, explicit: true });
    expect(page.items).toHaveLength(2);
    expect(page.nextOffset).toBeUndefined();
  });

  it("offset 越界返回空页且 total 仍是真实行数", () => {
    const page = listPageView(rows(4), { offset: 99, limit: 10, explicit: true });
    expect(page.items).toEqual([]);
    expect(page.total).toBe(4);
    expect(page.nextOffset).toBeUndefined();
  });

  it("显式分页被截断时同样给出下一页提示", () => {
    const page = listPageView(rows(30), { offset: 0, limit: 10, explicit: true });
    expect(page.items).toHaveLength(10);
    expect(page.nextOffset).toBe(10);
    expect(page.warning).toBe(STATE_PAGE_TRUNCATED_WARNING);
  });

  it("keys 按第一行的字段顺序输出，供模型按列读", () => {
    const page = listPageView([{ id: "a", coreEvent: "事件", order: 0 }], {
      offset: 0,
      limit: 10,
      explicit: true,
    });
    expect(page.keys).toEqual(["id", "coreEvent", "order"]);
  });

  it("空列表不产生 keys 与 nextOffset", () => {
    const page = listPageView([], { offset: 0, limit: 10, explicit: true });
    expect(page).toEqual({ items: [], total: 0 });
  });
});

// 2026-11 改编策略生成上下文超限：骨架 structured 里的分段检查点含全部逐集正文，
// 整份回给模型会撑爆窗口。读取契约改成「目录 + 按段分页」。
describe("骨架工作区的有界读取", () => {
  const structured = {
    skeletonGeneration: {
      format: "skeleton-generation-v1",
      inputHash: "in",
      contentHash: "out",
      completed: true,
      total: 3,
      attempts: { "source:0": { count: 2, reason: "context_limit" } },
      steps: [
        { key: "source:0", kind: "source", content: "源段".repeat(10) },
        {
          key: "plan_assignment",
          kind: "plan_assignment",
          content: "",
          episodeSources: [{ episode: 1, chapterIds: ["chp_1"] }],
        },
        {
          key: "episodes:1",
          kind: "episodes",
          content: "",
          episodes: [
            { episode: 1, content: "第1集".repeat(20) },
            { episode: 2, content: "第2集".repeat(30) },
          ],
        },
      ],
    },
    otherOwner: { keep: true },
  };

  it("目录只留元数据与每段体积，不透出任何段正文", () => {
    const summary = summarizeSkeletonWorkspace({ content: "正文", structured });
    const progress = summary.structured?.skeletonGeneration as Record<string, unknown>;
    expect(progress).toMatchObject({ completed: true, total: 3, stepCount: 3 });
    expect(progress.steps).toBeUndefined();
    expect(progress.attempts).toBeUndefined();
    expect(summary.structured?.otherOwner).toEqual({ keep: true });
    expect(summary.content).toBe("正文");
    // 段正文一律不进结果。
    expect(JSON.stringify(summary)).not.toContain("第1集");
    expect(JSON.stringify(summary)).not.toContain("源段");
  });

  it("目录逐段给出 key、kind、字符数与覆盖集号", () => {
    const summary = summarizeSkeletonWorkspace({ content: "", structured });
    expect(summary.stepCatalog).toEqual([
      { key: "source:0", kind: "source", characters: 20 },
      {
        key: "plan_assignment",
        kind: "plan_assignment",
        characters: 0,
        episodeSources: [{ episode: 1, chapterIds: ["chp_1"] }],
      },
      // 分集段的正文在 episodes[].content 里，两集都要计入（各 60 / 90 码点）。
      { key: "episodes:1", kind: "episodes", characters: 150, episodes: [1, 2] },
    ]);
    expect(summary.stepsChars).toBe(170);
  });

  it("没有检查点时原样返回，不改写未知形状", () => {
    const row = { content: "正文", structured: { something: 1 } };
    expect(summarizeSkeletonWorkspace(row)).toBe(row);
  });

  it("按段读返回该段正文并支持翻页", () => {
    // 两集正文各 60 / 90 码点，中间用空行连接，共 152 码点。
    const first = skeletonStepPage(structured, "episodes:1", { offset: 0, limit: 30 });
    expect(first).toMatchObject({ stepKey: "episodes:1", total: 152, nextOffset: 30 });
    expect(first?.chars).toHaveLength(30);
    const second = skeletonStepPage(structured, "episodes:1", { offset: 30, limit: 130 });
    expect(second?.chars.join("")).toBe(
      ["第1集".repeat(20), "第2集".repeat(30)].join("\n\n").slice(30),
    );
    expect(second?.nextOffset).toBeNull();
  });

  it("页长被夹在上限内，offset 越界给空页但 total 仍是真实长度", () => {
    const page = skeletonStepPage(structured, "source:0", {
      offset: 0,
      limit: 1_000_000,
    });
    expect(page?.chars).toHaveLength(Math.min(20, MAX_SKELETON_STEP_PAGE_CHARS));
    const beyond = skeletonStepPage(structured, "source:0", { offset: 999, limit: 10 });
    expect(beyond?.chars).toEqual([]);
    expect(beyond?.total).toBe(20);
    expect(beyond?.nextOffset).toBeNull();
  });

  it("未知 stepKey 返回 null，由调用方报错", () => {
    expect(skeletonStepPage(structured, "nope", { offset: 0, limit: 10 })).toBeNull();
    expect(skeletonStepPage(null, "source:0", { offset: 0, limit: 10 })).toBeNull();
  });
});

/**
 * 分页读取的纯逻辑契约：`read_project_state` 对可增长列表返回有界页，未显式分页时自动截断。
 *
 * 用源码外的纯函数断言，是因为分页语义是跨入口共享的（Agent 读、骨架读），只能有一个 owner；
 * 这里钉住 offset/limit 解析、自动截断与警告文案的取值，运行期接线由 `agent.ts` / `novelOrdering` 的测试覆盖。
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_STATE_PAGE_ITEMS,
  MAX_STATE_PAGE_ITEMS,
  STATE_PAGE_TRUNCATED_WARNING,
  listPageView,
  parseListPageRequest,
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

/**
 * 术语替换的客户端选择纯函数（D-618）：分组全选、对象全选、逐处勾选与计数，以及提交体的生成。
 */
import type { TextSearchItem } from "@/lib/server/projectTextSearch";
import { describe, expect, it } from "vitest";
import {
  GROUP_ORDER,
  buildSelections,
  countSelection,
  downstreamPagePath,
  groupItems,
  groupSelectionState,
  objectPagePath,
  objectSelectionState,
  selectAll,
  toggleGroup,
  toggleMatch,
  toggleObject,
  wholeWordAllowed,
} from "./termReplaceSelection";

function match(index: number) {
  return { index, start: index, end: index + 1, before: "", after: "" };
}

function item(
  objectId: string,
  over: Partial<TextSearchItem> & { counts?: number[] } = {},
): TextSearchItem {
  const counts = over.counts ?? [2];
  return {
    objectKind: "chapter",
    objectId,
    objectLabel: `Chapter ${objectId}`,
    group: "chapters",
    sourceHash: `hash-${objectId}`,
    fields: counts.map((count, fieldIndex) => ({
      ref: { objectKind: "chapter", objectId, fieldId: fieldIndex === 0 ? "content" : "title" },
      fieldLabelKey: "textField_chapter_content",
      matches: Array.from({ length: count }, (_, index) => match(index)),
    })),
    warnings: [],
    ...over,
  };
}

const a = item("a", { counts: [2, 1] });
const b = item("b", { counts: [3] });
const blocked = item("c", { blocked: "target_busy", counts: [4] });
const items = [a, b, blocked];

describe("selectAll / countSelection", () => {
  it("全选只含可替换对象，被阻塞的对象不计入", () => {
    const selection = selectAll(items);
    expect(countSelection(selection, items)).toEqual({ matches: 6, objects: 2 });
  });

  it("空选择计数为 0", () => {
    expect(countSelection({}, items)).toEqual({ matches: 0, objects: 0 });
  });
});

describe("toggleMatch / toggleObject / toggleGroup", () => {
  it("逐处勾选与取消，对象状态在 none / some / all 之间变化", () => {
    const field = a.fields[0] as TextSearchItem["fields"][number];
    let selection = toggleMatch({}, a, field, 1);
    expect(objectSelectionState(selection, a)).toBe("some");
    expect(countSelection(selection, items)).toEqual({ matches: 1, objects: 1 });
    selection = toggleMatch(selection, a, field, 1);
    expect(objectSelectionState(selection, a)).toBe("none");
    expect(selection).toEqual({});
  });

  it("对象全选：全选中则清空，否则补齐全部匹配", () => {
    const selection = toggleObject({}, a);
    expect(objectSelectionState(selection, a)).toBe("all");
    expect(countSelection(selection, [a])).toEqual({ matches: 3, objects: 1 });
    expect(objectSelectionState(toggleObject(selection, a), a)).toBe("none");
  });

  it("被阻塞的对象不能被勾选", () => {
    expect(toggleObject({}, blocked)).toEqual({});
    const field = blocked.fields[0] as TextSearchItem["fields"][number];
    expect(toggleMatch({}, blocked, field, 0)).toEqual({});
    expect(selectAll([blocked])).toEqual({});
  });

  it("分组全选：全部可选对象都选中时再点是清空；部分选中时补齐", () => {
    const field = a.fields[0] as TextSearchItem["fields"][number];
    const partial = toggleMatch({}, a, field, 0);
    expect(groupSelectionState(partial, items)).toBe("some");
    const full = toggleGroup(partial, items);
    expect(groupSelectionState(full, items)).toBe("all");
    expect(countSelection(full, items)).toEqual({ matches: 6, objects: 2 });
    expect(toggleGroup(full, items)).toEqual({});
  });
});

describe("buildSelections", () => {
  it("字段内全部匹配选中时用 all，部分选中时给升序下标，未选字段省略", () => {
    const aField = a.fields[0] as TextSearchItem["fields"][number];
    let selection = toggleMatch({}, a, aField, 1);
    selection = toggleObject(selection, b);
    const built = buildSelections(selection, items);
    expect(built).toEqual([
      {
        objectKind: "chapter",
        objectId: "a",
        sourceHash: "hash-a",
        fields: [{ ref: aField.ref, matchIndexes: [1] }],
      },
      {
        objectKind: "chapter",
        objectId: "b",
        sourceHash: "hash-b",
        fields: [
          { ref: (b.fields[0] as TextSearchItem["fields"][number]).ref, matchIndexes: "all" },
        ],
      },
    ]);
  });

  it("没有选择时返回空数组", () => {
    expect(buildSelections({}, items)).toEqual([]);
  });
});

describe("groupItems", () => {
  it("按固定分组顺序归组，分组内保持搜索结果顺序", () => {
    const asset = item("x", { objectKind: "asset", group: "assets" });
    const story = item("y", { objectKind: "novel", group: "novel" });
    const grouped = groupItems([asset, a, story, b]);
    expect(grouped.map((entry) => entry.group)).toEqual(["novel", "chapters", "assets"]);
    expect(grouped[1]?.items.map((entry) => entry.objectId)).toEqual(["a", "b"]);
    expect(GROUP_ORDER.indexOf("novel")).toBeLessThan(GROUP_ORDER.indexOf("video_tracks"));
  });
});

describe("wholeWordAllowed", () => {
  it("查找词含中日韩文字时不允许全词匹配", () => {
    expect(wholeWordAllowed("Alice")).toBe(true);
    expect(wholeWordAllowed("爱丽丝")).toBe(false);
    expect(wholeWordAllowed("アリス")).toBe(false);
    expect(wholeWordAllowed("Alice 爱")).toBe(false);
  });
});

describe("页面路由映射", () => {
  it("对象与下游影响按种类落到对应页面", () => {
    expect(objectPagePath("chapter")).toBe("novel");
    expect(objectPagePath("script_episode")).toBe("script");
    expect(objectPagePath("asset")).toBe("assets");
    expect(objectPagePath("storyboard")).toBe("production");
    expect(downstreamPagePath("chapter_events_outdated")).toBe("novel");
    expect(downstreamPagePath("asset_image_outdated")).toBe("assets");
    expect(downstreamPagePath("video_outdated")).toBe("production");
  });
});

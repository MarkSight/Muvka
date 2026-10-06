/**
 * 小说事件表 i18n 的 tripwire：表头文案只从字典取，不在页面里写死。
 *
 * 为什么读源码而不是渲染：小说页是超长客户端组件，渲染要备齐全套查询；这里的两条
 * 断言都是「页面里不该出现的字面量」，源码文本断言最直接。
 * 守护的契约：三语字典都备齐事件表头键；`EventsSheet` 内不得出现 `"Event"`、`"Plot"`
 * 这类英文表头字面量；章节序号与章内序号分成两列各自 +1。
 * 切片只认代码边界（`function EventsSheet` 起到下一个顶层函数前），不认注释文本：
 * 早前拿分节线当锚点，分节线译成中文后 `indexOf` 返回 -1，切片退化成扫到文件尾、
 * 断言跟着变宽。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../../../lib/i18n/dictionaries";

/**
 * 取 `function <声明>` 之后到下一个顶层函数声明之前的源码。
 *
 * 用代码边界当锚点：注释里的分节线改措辞就会失配，而失配时 `indexOf` 返回 -1，
 * `slice` 会一路取到文件末尾，断言会悄悄变宽。
 */
function functionSlice(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  const end = source.indexOf("\nfunction ", start + 1);
  return source.slice(start, end === -1 ? undefined : end);
}

describe("novel events sheet i18n", () => {
  it("has localized labels for all event table headers", () => {
    for (const dict of Object.values(DICTIONARIES)) {
      expect(dict.eventCore).toBeTruthy();
      expect(dict.plotRelevance).toBeTruthy();
      expect(dict.informationDensity).toBeTruthy();
      expect(dict.durationSecondsShort).toBeTruthy();
      expect(dict.emotionalIntensity).toBeTruthy();
      expect(dict.adaptationValue).toBeTruthy();
    }
  });

  it("does not hard-code the event metric headers in the events sheet", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./novel/page.tsx", import.meta.url)),
      "utf8",
    );
    const eventsSheet = functionSlice(source, "function EventsSheet");

    expect(eventsSheet).not.toContain('"Event"');
    expect(eventsSheet).not.toContain('"Plot"');
    expect(eventsSheet).not.toContain('"Info"');
    expect(eventsSheet).not.toContain('"Sec"');
    expect(eventsSheet).not.toContain('"Emotion"');
    expect(eventsSheet).not.toContain('"Value"');
  });

  it("renders chapter position in the group header and in-chapter event position as its own column", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./novel/page.tsx", import.meta.url)),
      "utf8",
    );
    const eventsSheet = functionSlice(source, "function EventsSheet");

    // 章节序号改在按章分组的标题里显示（T-E03-F02-017），章内事件序号仍是独立的 `t.events` 列。
    expect(eventsSheet).toContain("t.events");
    expect(eventsSheet).toContain("head.chapterIndex + 1");
    expect(eventsSheet).toContain("event.eventIndex + 1");
    expect(eventsSheet).not.toContain("{i + 1}");
  });
});

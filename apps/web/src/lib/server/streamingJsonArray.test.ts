/**
 * 流式 JSON 数组解析器的边界测试：元素只在闭合大括号到达时才交出。
 *
 * 守护的契约：解析器要容忍前置说明文字与 ```json 围栏、字符串字面量与转义里的括号、元素内嵌对象；
 * 不符合 schema 的元素丢弃、其余保留；多次 feed 不重复吐出已发出的元素，未闭合的尾部留到下一轮。
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createJsonArrayStreamer } from "./streamingJsonArray";

const Element = z.object({ title: z.string(), outline: z.string().optional() });

describe("streaming json array", () => {
  it("emits each element as its closing brace arrives", () => {
    const s = createJsonArrayStreamer(Element);
    expect(s.feed('[{"title":"A"')).toEqual([]); // 还没闭合
    expect(s.feed('},{"title":"B"}')).toEqual([{ title: "A" }, { title: "B" }]);
  });

  it("skips leading prose and ```json fences", () => {
    const s = createJsonArrayStreamer(Element);
    const all = s.feed('Here you go:\n```json\n[{"title":"X"}]\n```');
    expect(all).toEqual([{ title: "X" }]);
  });

  it("respects braces inside string literals and escapes", () => {
    const s = createJsonArrayStreamer(Element);
    const out = s.feed('[{"title":"a }{ b","outline":"x \\" } y"}]');
    expect(out).toEqual([{ title: "a }{ b", outline: 'x " } y' }]);
  });

  it("handles nested objects within an element", () => {
    const Nested = z.object({ title: z.string(), meta: z.object({ n: z.number() }) });
    const s = createJsonArrayStreamer(Nested);
    const out = s.feed('[{"title":"A","meta":{"n":1}},{"title":"B","meta":{"n":2}}]');
    expect(out).toEqual([
      { title: "A", meta: { n: 1 } },
      { title: "B", meta: { n: 2 } },
    ]);
  });

  it("drops elements that fail the schema, keeps valid ones", () => {
    const s = createJsonArrayStreamer(Element);
    const out = s.feed('[{"nope":1},{"title":"ok"}]');
    expect(out).toEqual([{ title: "ok" }]);
  });

  it("does not re-emit elements across feeds and ignores a trailing partial", () => {
    const s = createJsonArrayStreamer(Element);
    expect(s.feed('[{"title":"A"},')).toEqual([{ title: "A" }]);
    expect(s.feed('{"title":"B"},{"title":"C"')).toEqual([{ title: "B" }]); // C 还没闭合
    expect(s.feed("}]")).toEqual([{ title: "C" }]);
  });

  it("requires an element schema, not the whole array schema", () => {
    const item = z.object({ title: z.string(), outline: z.string() });
    const s = createJsonArrayStreamer(item);
    expect(s.feed('[{"title":"A","outline":"beat"}]')).toEqual([{ title: "A", outline: "beat" }]);

    const wrong = createJsonArrayStreamer(item.array());
    expect(wrong.feed('[{"title":"A","outline":"beat"}]')).toEqual([]);
  });
});

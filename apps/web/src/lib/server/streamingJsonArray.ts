/**
 * 流式 LLM 输出里的顶层 JSON 数组增量读取器：把文本增量喂给 {@link createJsonArrayStreamer}，
 * 每次返回自上一条之后刚变得完整、且通过元素 schema 的数组元素，从而做到「校验过的行逐条显示」，
 * 不必等整个数组结束。
 *
 * 边界：刻意宽松、尽力而为——开头的散文与 ```json 围栏会被跳过，花括号计数认字符串与转义；
 * 解析或校验不过的片段被静默丢弃。权威解析仍在结尾由 {@link parseJsonArrayWithSchema} 完成，
 * 这里只用于实时界面反馈。
 * 不变量：只认顶层对象元素（`{…}`），标量与嵌套数组元素不会被产出；`feed` 只接受增量，
 * 调用方重复喂已喂过的文本会导致重复产出。
 * 调用方契约：传入的 schema 必须与最终权威解析用的 schema 相同，否则可能出现「实时显示了、结尾却校验失败」。
 */

import type { z } from "zod";

/**
 * 创建一个增量读取器。
 *
 * `feed(delta)` 追加文本并返回本次新完成且校验通过的元素；内部状态只有已扫到的游标与嵌套深度，
 * 所以同一个增量读取器必须按顺序串行 `feed`，不能乱序或并发。
 */
export function createJsonArrayStreamer<T>(schema: z.ZodType<T>) {
  let buf = "";
  let cursor = 0;
  let started = false;
  let depth = 0; // 对象花括号嵌套深度
  let inString = false;
  let escaped = false;
  let objStart = -1; // 当前顶层对象的开括号下标

  return {
    /** 追加一段增量；返回自上一条以来新完成且通过 schema 的元素。 */
    feed(delta: string): T[] {
      if (!delta) return [];
      buf += delta;
      const out: T[] = [];
      for (; cursor < buf.length; cursor++) {
        const ch = buf[cursor];
        if (!started) {
          // 开头的散文与代码围栏都跳过：只认第一个 `[`。
          if (ch === "[") started = true;
          continue;
        }
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          if (depth === 0) objStart = cursor;
          depth++;
        } else if (ch === "}") {
          if (depth > 0) depth--;
          if (depth === 0 && objStart >= 0) {
            const slice = buf.slice(objStart, cursor + 1);
            objStart = -1;
            const element = tryParseElement(slice, schema);
            if (element !== undefined) out.push(element);
          }
        }
      }
      return out;
    },
  };
}

/** 解析单个切片并校验；失败（非法 JSON 或不符合 schema）返回 undefined，由调用方丢弃。 */
function tryParseElement<T>(slice: string, schema: z.ZodType<T>): T | undefined {
  let value: unknown;
  try {
    value = JSON.parse(slice);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

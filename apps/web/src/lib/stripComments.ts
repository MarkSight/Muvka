/**
 * 从 TypeScript/TSX 源码里剥掉注释，其余文本原样保留。
 *
 * 用途：本仓库有若干「按源码文本断言」的测试（tripwire），其中两条要求某些文件里
 * 不得出现硬编码中文文案（`dictionaries.test.ts`、`promo_batch/page.test.ts`）。
 * 注释本身不参与运行，注释用中文写是 D-002 的要求，不该被这类断言误伤；
 * 剥掉注释再匹配，断言仍然盯着真正的字符串字面量。
 *
 * 不变量：
 *   1. 注释替换为等长空白（换行保留），剥离后文本与原文本的行号、列号一致，
 *      断言失败时报的位置仍指向真实代码。
 *   2. 字符串字面量、模板字符串、正则字面量里的注释符号不算注释，原样保留——
 *      剥多了会把「字符串里有中文」这个真问题一起放过。
 *
 * 边界：只处理注释，不做语法分析，也不校验剥离结果能否解析。
 */

/**
 * 返回剥离注释后的源码；除注释被换成空白外，与原文本逐字符等长。
 *
 * 只做词法扫描，不建语法树，所以不会因为源码有语法错误而失败。
 * 字符串、模板字符串与正则字面量里的内容原样保留。
 */
export function stripComments(source: string): string {
  const out = source.split("");
  const n = source.length;
  let i = 0;
  /** 上一个非空白字符，用来判断 `/` 是正则开头还是除号。 */
  let prevSignificant = "";

  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < n; k += 1) {
      if (out[k] !== "\n") out[k] = " ";
    }
  };

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      let end = i;
      while (end < n && source[end] !== "\n") end += 1;
      blank(i, end);
      i = end;
      continue;
    }

    if (ch === "/" && next === "*") {
      let end = i + 2;
      while (end < n && !(source[end] === "*" && source[end + 1] === "/")) end += 1;
      end = Math.min(end + 2, n);
      blank(i, end);
      i = end;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let end = i + 1;
      while (end < n) {
        if (source[end] === "\\") {
          end += 2;
          continue;
        }
        if (source[end] === quote) break;
        end += 1;
      }
      i = end + 1;
      prevSignificant = quote;
      continue;
    }

    if (ch === "/" && regexCanStartAfter(prevSignificant)) {
      let end = i + 1;
      let inClass = false;
      let closed = false;
      while (end < n) {
        const c = source[end];
        if (c === "\\") {
          end += 2;
          continue;
        }
        if (c === "\n") break;
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          closed = true;
          break;
        }
        end += 1;
      }
      if (closed) {
        i = end + 1;
        prevSignificant = "/";
        continue;
      }
    }

    // `i < n` 保证 `ch` 有值；显式判空只为让类型收窄，行为与直接比较一致。
    if (ch !== undefined && !/\s/.test(ch)) prevSignificant = ch;
    i += 1;
  }

  return out.join("");
}

/**
 * 正则字面量只可能跟在这些字符后面；`)`、`]`、标识符之后按除法处理，
 * 避免把 `a / b / c` 之间的部分误当成正则体吃掉后面的注释。
 */
function regexCanStartAfter(prev: string): boolean {
  return prev === "" || "([{,;:=!&|?+-*%^~<>".includes(prev);
}

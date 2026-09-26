/**
 * 改写档位的判据与候选校验：由选区决定改写粒度，并挡掉结构不合法的候选结果。
 *
 * 纯函数模块：不依赖 React、不取数、无副作用。`classifyRewriteScope` 由 `MarkdownEditor` 在选区变化时调用；
 * `validateRewriteResult` 目前只有测试调用，生产写回路径还没接上（见任务 findings）。
 * 档位边界与校验用例见 `rewriteTierPolicy.test.ts`。
 */

/** 改写粒度。`none` 表示没有可改写的选区，调用方据此不显示改写入口。 */
export type RewriteScope = "none" | "word" | "sentence" | "paragraph";

/** 选区里出现空行即视为整段改写，优先于长度判据。 */
export const PARAGRAPH_BREAK_PATTERN = /\n\s*\n/;
/** 词档的选区长度上限（含端点，单位：字符）；超过即升到句子档。 */
export const WORD_TIER_MAX_CHARS = 12;
/** 句子档的选区长度上限（含端点，单位：字符）；超过即升到段落档。 */
export const SENTENCE_TIER_MAX_CHARS = 200;

/** 把选区端点夹到 `[0, textLength]` 的整数；非有限值按 0 处理。 */
function clampSelectionBoundary(value: number, textLength: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.trunc(value), 0), textLength);
}

/**
 * 由选区判定改写档位。
 *
 * 判据顺序：空选区（含只点光标、拖回原处、倒序选区归一化后为空）→ `none`；选区里含空行 →
 * `paragraph`；否则按长度分档，`word` 与 `sentence` 的上限都含端点。
 * 端点倒序或越界由 `clampSelectionBoundary` 归一化，调用方不需要先排序。
 */
export function classifyRewriteScope(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): RewriteScope {
  const source = typeof text === "string" ? text : "";
  const start = clampSelectionBoundary(selectionStart, source.length);
  const end = clampSelectionBoundary(selectionEnd, source.length);
  const lower = Math.min(start, end);
  const upper = Math.max(start, end);

  if (lower === upper) return "none";

  const selectedText = source.slice(lower, upper);
  if (PARAGRAPH_BREAK_PATTERN.test(selectedText)) return "paragraph";

  const length = upper - lower;
  if (length <= WORD_TIER_MAX_CHARS) return "word";
  if (length <= SENTENCE_TIER_MAX_CHARS) return "sentence";
  return "paragraph";
}

/** 候选校验结果。`structure` = 结果本身不合法，`overscope` = 结果超出了当前档位允许的范围。 */
export type RewriteValidationResult =
  | { ok: true }
  | { ok: false; reason: "structure" | "overscope" };

/**
 * 校验改写候选能否落到当前档位。
 *
 * 结构不合法：入参不是字符串、档位是 `none`、结果去掉空白后为空、含控制字符（保留 9/10/13，
 * 即制表、换行、回车）；`overscope`：结果长度超过原文长度的 3 倍（原文为空时任何非空结果都超限），
 * 或词/句子档的结果里出现换行——这两种档位的预览只允许在一行内，段落结构只由段落档接受。
 * 目前没有生产调用方接入，写回路径不会自动挡下不合法的候选。
 */
export function validateRewriteResult(
  scope: RewriteScope,
  sourceText: string,
  resultText: string,
): RewriteValidationResult {
  if (typeof sourceText !== "string" || typeof resultText !== "string") {
    return { ok: false, reason: "structure" };
  }
  if (scope === "none" || resultText.trim().length === 0) {
    return { ok: false, reason: "structure" };
  }
  if (
    [...resultText].some((character) => {
      const code = character.charCodeAt(0);
      return (
        code === 0 ||
        (code >= 1 && code <= 8) ||
        code === 11 ||
        code === 12 ||
        (code >= 14 && code <= 31)
      );
    })
  ) {
    return { ok: false, reason: "structure" };
  }

  // 上限取原文长度的 3 倍；原文为空时上限为 0，任何非空结果都算越界。
  const maximumLength = sourceText.length === 0 ? 0 : sourceText.length * 3;
  if (resultText.length > maximumLength) {
    return { ok: false, reason: "overscope" };
  }

  // 词档与句子档的预览只占一行；段落结构只允许出现在段落档的呈现里。
  if ((scope === "word" || scope === "sentence") && /[\r\n]/.test(resultText)) {
    return { ok: false, reason: "overscope" };
  }

  return { ok: true };
}

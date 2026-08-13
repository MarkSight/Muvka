export type RewriteScope = "none" | "word" | "sentence" | "paragraph";

export const PARAGRAPH_BREAK_PATTERN = /\n\s*\n/;
export const WORD_TIER_MAX_CHARS = 12;
export const SENTENCE_TIER_MAX_CHARS = 200;

function clampSelectionBoundary(value: number, textLength: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.trunc(value), 0), textLength);
}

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

export type RewriteValidationResult =
  | { ok: true }
  | { ok: false; reason: "structure" | "overscope" };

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

  const maximumLength = sourceText.length === 0 ? 0 : sourceText.length * 3;
  if (resultText.length > maximumLength) {
    return { ok: false, reason: "overscope" };
  }

  // Word and sentence previews stay local to one line. Paragraph structure is
  // deliberately accepted only by the paragraph presentation.
  if ((scope === "word" || scope === "sentence") && /[\r\n]/.test(resultText)) {
    return { ok: false, reason: "overscope" };
  }

  return { ok: true };
}

export type SourceAnchor = {
  sourceStart: number;
  sourceEnd: number;
  sourceQuote: string;
};

export type SourceAnchorEvaluation =
  | { status: "missing" }
  | { status: "valid"; start: number; end: number }
  | { status: "stale"; matches: number; suggestion?: { start: number; end: number } };

export function evaluateSourceAnchor(
  chapterContent: string,
  anchor: SourceAnchor | null | undefined,
): SourceAnchorEvaluation {
  if (!anchor) return { status: "missing" };
  if (
    anchor.sourceStart >= 0 &&
    anchor.sourceEnd > anchor.sourceStart &&
    chapterContent.slice(anchor.sourceStart, anchor.sourceEnd) === anchor.sourceQuote
  ) {
    return { status: "valid", start: anchor.sourceStart, end: anchor.sourceEnd };
  }

  const matches: number[] = [];
  if (anchor.sourceQuote.length > 0) {
    let from = 0;
    while (from <= chapterContent.length - anchor.sourceQuote.length) {
      const index = chapterContent.indexOf(anchor.sourceQuote, from);
      if (index < 0) break;
      matches.push(index);
      from = index + 1;
    }
  }
  const onlyMatch = matches.length === 1 ? matches[0] : undefined;
  return {
    status: "stale",
    matches: matches.length,
    ...(onlyMatch === undefined
      ? {}
      : { suggestion: { start: onlyMatch, end: onlyMatch + anchor.sourceQuote.length } }),
  };
}

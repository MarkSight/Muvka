interface EstimateTextareaRowsOptions {
  minRows: number;
  charsPerLine: number;
}

export function estimateTextareaRows(
  value: string,
  { minRows, charsPerLine }: EstimateTextareaRowsOptions,
): number {
  const safeCharsPerLine = Math.max(1, charsPerLine);
  const lines = value.split("\n");
  const estimatedRows = lines.reduce((total, line) => {
    return total + Math.max(1, Math.ceil(Array.from(line).length / safeCharsPerLine));
  }, 0);

  return Math.max(minRows, estimatedRows);
}

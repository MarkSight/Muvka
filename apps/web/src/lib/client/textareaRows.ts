interface EstimateTextareaRowsOptions {
  /** 保底行数，估算值不小于它。 */
  minRows: number;
  /** 一行大致能放下的字符数，由调用方按字号与宽度估；小于 1 时按 1 处理。 */
  charsPerLine: number;
}

/**
 * 按字符数估算文本域需要的行数，供随内容增高的文本域设置 `rows`。
 *
 * 按显式换行拆行，每行用「码点数 / `charsPerLine`」向上取整（中文一字算一个，代理对算一个），
 * 空行也占一行，最后取 `minRows` 与实际值中较大的一个。这是估算：不测真实换行宽度，
 * 也不监听输入高度，只用于让内容多时尽量不出现框内滚动条。
 */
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

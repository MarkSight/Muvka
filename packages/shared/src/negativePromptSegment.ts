/**
 * Negative-prompt text segmentation without schema changes.
 *
 * The main prompt body and the negative prompt share one free-text field. A
 * fixed trailing block delimits the two so workers/UI can split them without a
 * new DB column. Same architectural pattern as `assetMentions.ts`.
 */

const SEPARATOR = "\n---negative---\n";
const SEPARATOR_MARKER = "---negative---";
const ESCAPED_MARKER = "---neg\\ative---";

function escapeNegative(text: string): string {
  if (!text.includes(SEPARATOR_MARKER)) return text;
  return text.split(SEPARATOR_MARKER).join(ESCAPED_MARKER);
}

function unescapeNegative(text: string): string {
  if (!text.includes(ESCAPED_MARKER)) return text;
  return text.split(ESCAPED_MARKER).join(SEPARATOR_MARKER);
}

export function splitNegativeSegment(text: string): { main: string; negative: string } {
  if (!text) return { main: "", negative: "" };
  const idx = text.indexOf(SEPARATOR);
  if (idx < 0) return { main: text, negative: "" };
  const main = text.slice(0, idx);
  const negative = text.slice(idx + SEPARATOR.length);
  return { main, negative: unescapeNegative(negative) };
}

export function joinNegativeSegment(main: string, negative: string): string {
  const trimmedMain = main ?? "";
  const trimmedNegative = (negative ?? "").trim();
  if (!trimmedNegative) return trimmedMain;
  return `${trimmedMain}${SEPARATOR}${escapeNegative(trimmedNegative)}`;
}

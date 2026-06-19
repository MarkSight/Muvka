/**
 * Bridge from the agent's `storyboard_table` workspace doc (a Markdown shot
 * table the model reliably authors) to structured `storyboards` rows (what the
 * production shot-table UI renders and image/video generation consumes).
 *
 * The storyboard-table skill writes the table as Markdown inside a
 * `<storyboardTable>` block; without this parser the rows are never created and
 * the shot table reads empty even though the model "wrote the storyboard".
 *
 * Column structure (headers + header→column matching) is NOT defined here — it
 * comes from the shared `STORYBOARD_COLUMNS` manifest, the single source of
 * truth this parser and the storyboard-table skill both derive from.
 *
 * Output objects are intentionally shaped for `normalizeStoryboardInput` +
 * `resolveStoryboardAssetRefs`, so the row-writing pipeline is shared with the
 * `<storyboardItem>` capture path.
 */

import { type StoryboardColumnKey, classifyStoryboardHeader } from "@markartland/shared";

/** A parsed shot, keyed for the shared storyboard-row normalizer. */
export interface ParsedStoryboardTableRow {
  visualPrompt: string;
  scene: string;
  action: string;
  subtitle: string;
  shotSize: string;
  cameraMovement: string;
  durationSec?: number;
  videoDesc: { emotion: string; soundEffects: string[]; lighting: string };
  associateAssetsIds: string[];
  associateAssetsNames: string[];
}

function splitRow(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|")) body = body.slice(0, -1);
  return body.split("|").map((cell) => cell.trim());
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, "")));
}

function isBlank(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  return trimmed === "" || trimmed === "—" || trimmed === "-" || trimmed === "–" || trimmed === "/";
}

/** "[101, 100, 300]" / "101、100" / "101 100" → ["101","100","300"]. */
function parseTokenList(value: string | undefined): string[] {
  if (isBlank(value)) return [];
  const inner = (value as string).replace(/^\s*\[/, "").replace(/\]\s*$/, "");
  return inner
    .split(/[,，、;；\s]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && token !== "—" && token !== "-");
}

function parseDuration(value: string | undefined): number | undefined {
  if (isBlank(value)) return undefined;
  const match = (value as string).match(/-?\d+(?:\.\d+)?/);
  if (!match) return undefined;
  const n = Number(match[0]);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function composeAction(action: string, facing: string, spatial: string): string {
  const parts = [action.trim()];
  if (!isBlank(facing)) parts.push(`朝向：${facing.trim()}`);
  if (!isBlank(spatial)) parts.push(`空间关系：${spatial.trim()}`);
  return parts.filter((part) => part.length > 0).join("；");
}

/**
 * Parse the Markdown shot table into structured rows. Returns [] when no usable
 * table is present, so callers can safely no-op (leaving any existing rows and
 * the human-readable doc untouched).
 */
export function parseStoryboardTableDoc(content: string): ParsedStoryboardTableRow[] {
  const lines = content.split("\n").map((line) => line.trim());
  const tableLines = lines.filter((line) => line.startsWith("|") && line.includes("|", 1));
  if (tableLines.length < 2) return [];

  const headerCells = splitRow(tableLines[0] as string);
  const columns = headerCells.map(classifyStoryboardHeader);
  // A real shot table must at least describe the picture; otherwise this is
  // some other pipe-delimited content we should not coerce into shots.
  if (!columns.includes("visual")) return [];

  const get = (cells: string[], column: StoryboardColumnKey): string => {
    const index = columns.indexOf(column);
    return index >= 0 ? (cells[index] ?? "") : "";
  };

  const rows: ParsedStoryboardTableRow[] = [];
  for (const line of tableLines.slice(1)) {
    const cells = splitRow(line);
    if (isSeparatorRow(cells)) continue;
    const visual = get(cells, "visual");
    // Skip a repeated header or an empty filler row.
    if (isBlank(visual) || classifyStoryboardHeader(visual) === "visual") continue;

    const action = composeAction(get(cells, "action"), get(cells, "facing"), get(cells, "spatial"));
    rows.push({
      visualPrompt: visual.trim(),
      scene: isBlank(get(cells, "scene")) ? "" : get(cells, "scene").trim(),
      action,
      subtitle: isBlank(get(cells, "subtitle")) ? "" : get(cells, "subtitle").trim(),
      shotSize: isBlank(get(cells, "shotSize")) ? "" : get(cells, "shotSize").trim(),
      cameraMovement: isBlank(get(cells, "cameraMovement"))
        ? ""
        : get(cells, "cameraMovement").trim(),
      durationSec: parseDuration(get(cells, "duration")),
      videoDesc: {
        emotion: isBlank(get(cells, "emotion")) ? "" : get(cells, "emotion").trim(),
        soundEffects: parseTokenList(get(cells, "soundEffects")).length
          ? splitSoundEffects(get(cells, "soundEffects"))
          : [],
        lighting: "",
      },
      associateAssetsIds: parseTokenList(get(cells, "assetIds")),
      associateAssetsNames: parseTokenList(get(cells, "assetNames")),
    });
  }
  return rows;
}

/** Sound effects use "+" / "、" as separators between distinct physical sources. */
function splitSoundEffects(value: string): string[] {
  if (isBlank(value)) return [];
  return value
    .split(/[+＋、,，;；]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "—" && part !== "-");
}

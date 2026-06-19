/**
 * Bridge from the agent's `storyboard_table` workspace doc (a Markdown shot
 * table the model reliably authors) to structured `storyboards` rows (what the
 * production shot-table UI renders and image/video generation consumes).
 *
 * The storyboard-table skill writes the table as Markdown inside a
 * `<storyboardTable>` block; without this parser the rows are never created and
 * the shot table reads empty even though the model "wrote the storyboard".
 *
 * Output objects are intentionally shaped for `normalizeStoryboardInput` +
 * `resolveStoryboardAssetRefs`, so the row-writing pipeline is shared with the
 * `<storyboardItem>` capture path.
 */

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

type Column =
  | "order"
  | "visual"
  | "scene"
  | "assetNames"
  | "duration"
  | "shotSize"
  | "cameraMovement"
  | "action"
  | "facing"
  | "spatial"
  | "emotion"
  | "subtitle"
  | "soundEffects"
  | "assetIds";

/**
 * Map a header cell to a canonical column. Order matters: the more specific
 * "associated asset id/name" checks run before the bare "asset" check.
 */
function classifyHeader(raw: string): Column | null {
  const h = raw.toLowerCase().replace(/\s+/g, "");
  if (
    /(资产id|資產id|assetid|关联id|关联资产id)/.test(h) ||
    (h.includes("id") && h.includes("资产"))
  )
    return "assetIds";
  if (h.includes("资产名称") || h.includes("資產名稱") || (h.includes("资产") && h.includes("名")))
    return "assetNames";
  if (h.includes("资产") || h.includes("資產") || h.includes("asset")) return "assetNames";
  if (h.includes("画面") || h.includes("描述") || h.includes("visual") || h.includes("镜头描述"))
    return "visual";
  if (h.includes("场景") || h.includes("地点") || h.includes("scene") || h.includes("location"))
    return "scene";
  if (h.includes("时长") || h.includes("時長") || h.includes("duration") || h.includes("秒"))
    return "duration";
  if (h.includes("景别") || h.includes("景別") || h.includes("shot")) return "shotSize";
  if (h.includes("运镜") || h.includes("運鏡") || h.includes("镜头运动") || h.includes("camera"))
    return "cameraMovement";
  if (h.includes("角色动作") || h.includes("动作") || h.includes("action")) return "action";
  if (h.includes("朝向") || h.includes("facing") || h.includes("orientation")) return "facing";
  if (h.includes("空间") || h.includes("空間") || h.includes("spatial")) return "spatial";
  if (h.includes("情绪") || h.includes("情緒") || h.includes("emotion")) return "emotion";
  if (
    h.includes("台词") ||
    h.includes("台詞") ||
    h.includes("对白") ||
    h.includes("dialogue") ||
    h.includes("line")
  )
    return "subtitle";
  if (h.includes("音效") || h.includes("声音") || h.includes("sound") || h.includes("sfx"))
    return "soundEffects";
  if (h.includes("序") || h.includes("镜号") || h.includes("编号") || h === "no" || h === "#")
    return "order";
  return null;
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
  const columns = headerCells.map(classifyHeader);
  // A real shot table must at least describe the picture; otherwise this is
  // some other pipe-delimited content we should not coerce into shots.
  if (!columns.includes("visual")) return [];

  const get = (cells: string[], column: Column): string => {
    const index = columns.indexOf(column);
    return index >= 0 ? (cells[index] ?? "") : "";
  };

  const rows: ParsedStoryboardTableRow[] = [];
  for (const line of tableLines.slice(1)) {
    const cells = splitRow(line);
    if (isSeparatorRow(cells)) continue;
    const visual = get(cells, "visual");
    // Skip a repeated header or an empty filler row.
    if (isBlank(visual) || classifyHeader(visual) === "visual") continue;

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

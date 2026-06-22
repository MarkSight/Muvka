import { type MarkArtLandDb, directorStyles, projects } from "@markartland/db";
import { DEFAULT_VIDEO_RATIO } from "@markartland/shared/projectOptions";
import { eq } from "drizzle-orm";
import { skillSource } from "./skills";

export type ArtManualAssetType = "character" | "scene" | "prop";

/** Loosely compare identifiers across the artStyle ↔ skill-name slug gap
 * (e.g. "2d_flat_design" vs "style-2-d-flat-design"): drop everything but
 * lowercase letters and digits so separator/hyphenation differences vanish. */
const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const MANUAL_HEADINGS: Record<ArtManualAssetType, { base: RegExp; derivative: RegExp }> = {
  character: {
    base: /人物基础形象生成|人物(?:基础)?形象生成|角色(?:基础)?形象生成|art[_ -]?character(?![_ -]?derivative)/i,
    derivative: /人物衍生资产生成|角色衍生资产生成|art[_ -]?character[_ -]?derivative/i,
  },
  prop: {
    base: /道具图像生成|道具(?:设定)?图|art[_ -]?prop(?![_ -]?derivative)/i,
    derivative: /道具衍生(?:状态|资产)?生成|art[_ -]?prop[_ -]?derivative/i,
  },
  scene: {
    base: /场景图(?:像)?生成|场景主视图|art[_ -]?scene(?![_ -]?derivative)/i,
    derivative: /场景衍生资产生成|art[_ -]?scene[_ -]?derivative/i,
  },
};

const ANY_MANUAL_HEADING =
  /人物基础形象生成|人物(?:基础)?形象生成|角色(?:基础)?形象生成|人物衍生资产生成|角色衍生资产生成|道具图像生成|道具(?:设定)?图|道具衍生(?:状态|资产)?生成|场景图(?:像)?生成|场景主视图|场景衍生资产生成|art[_ -]?(?:character|prop|scene)/i;

/** Inner sub-skill frontmatter marker, e.g. `name: art_character`. The bundled
 * `style-*` pack concatenates several sub-skill SKILL.md files; only the pack's
 * own leading frontmatter is stripped at load, so each sub-skill's frontmatter
 * survives verbatim inside the instructions body. These `name:` ids are
 * machine-stable, so sectioning by them is immune to the Chinese-heading drift
 * that silently breaks the regex fallback (see {@link extractArtManualSection}). */
const FRONTMATTER_NAME_RE = /^name:\s*([A-Za-z0-9_]+)\s*$/;

type FrontmatterBlock = { name: string; fmOpen: number; contentStart: number };

/** Locate every inner sub-skill frontmatter block in the (scaffolding-stripped)
 * pack body, in document order. A block is a `name:` line wrapped in a `---`
 * fence whose other lines are all `key:` fields. */
function frontmatterBlocks(lines: string[]): FrontmatterBlock[] {
  const blocks: FrontmatterBlock[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = (lines[i] ?? "").match(FRONTMATTER_NAME_RE);
    if (!match) continue;

    // Opening fence: the nearest preceding lone `---`, reachable across only
    // blank lines and other `key:` frontmatter fields.
    let open = -1;
    for (let j = i - 1; j >= 0; j -= 1) {
      const text = (lines[j] ?? "").trim();
      if (text === "---") {
        open = j;
        break;
      }
      if (text !== "" && !/^[A-Za-z0-9_-]+:/.test(text)) break;
    }
    if (open < 0) continue;

    // Closing fence: the next lone `---` after the name line.
    let close = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const text = (lines[j] ?? "").trim();
      if (text === "---") {
        close = j;
        break;
      }
      if (text !== "" && !/^[A-Za-z0-9_-]+:/.test(text)) break;
    }
    if (close < 0) continue;

    blocks.push({ name: match[1] ?? "", fmOpen: open, contentStart: close + 1 });
  }
  return blocks;
}

/** Section a frontmatter-convention pack (one that carries `name: art_*`
 * sub-skill markers) by those markers. Returns null when the pack does not use
 * this convention or has no block for the requested type, so the caller can
 * fall back to heading-based extraction. */
export function extractFrontmatterManual(
  lines: string[],
  type: ArtManualAssetType,
  derivative: boolean,
): string | null {
  const blocks = frontmatterBlocks(lines);
  const firstArt = blocks.find((b) => b.name.startsWith("art_"));
  if (!firstArt) return null;

  const targetName = derivative ? `art_${type}_derivative` : `art_${type}`;
  const targetIdx = blocks.findIndex((b) => b.name === targetName);
  if (targetIdx < 0) return null;

  const target = blocks[targetIdx];
  if (!target) return null;
  const next = blocks[targetIdx + 1];
  const end = next ? next.fmOpen : lines.length;

  const prelude = lines.slice(0, firstArt.fmOpen).join("\n").trim();
  const section = lines.slice(target.contentStart, end).join("\n").trim();
  if (!section) return null;
  return [prelude, section].filter(Boolean).join("\n\n---\n\n");
}

function headingLine(line: string): string | null {
  const match = line.match(/^#{1,3}\s+(.+?)\s*$/);
  return match?.[1] ?? null;
}

/** A markdown code-fence delimiter (```), which some packs wrap anchor values
 * in. Such a line is never itself a prompt value. */
function isFence(trimmed: string): boolean {
  return /^`{3,}/.test(trimmed);
}

/**
 * Drop the agent-facing scaffolding the bundled SKILL.md carries for the
 * orchestration agent — the `## Tool Mapping` table (legacy → core tool names)
 * and the workspace-state notes that follow it. The image-prompt model only
 * needs the visual bible (the imported `prefix.md` never includes this), so it is
 * removed before the manual becomes a system prompt. Idempotent: a pack without
 * the block is returned unchanged.
 */
export function stripAgentScaffolding(pack: string): string {
  const lines = pack.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Tool Mapping\b/i.test(l));
  if (start < 0) return pack;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,6}\s/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n").trim();
}

/**
 * Extract the imported per-object visual manual from a bundled style
 * skill. The imported skills concatenate global style rules, asset manuals,
 * and director/storyboard manuals into one file, while the reference flow passes only
 * `art_character` / `art_scene` / `art_prop` to the LLM. Keeping the global
 * prelude and one matching section avoids cross-contamination between
 * character sheets, prop sheets, scene images, and storyboard rules.
 */
export function extractArtManualSection(
  pack: string,
  type: ArtManualAssetType,
  derivative: boolean,
): string {
  const cleaned = stripAgentScaffolding(pack);
  const lines = cleaned.split(/\r?\n/);

  // Prefer the machine-stable `name: art_*` sub-skill markers when the pack uses
  // them — heading text drifts (e.g. "通用角色四视图标准手册" never matches the
  // character regex), but the frontmatter id does not.
  const byMarker = extractFrontmatterManual(lines, type, derivative);
  if (byMarker) return byMarker;

  const target = derivative ? MANUAL_HEADINGS[type].derivative : MANUAL_HEADINGS[type].base;
  let start = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const heading = headingLine(lines[i] ?? "");
    if (heading && target.test(heading)) {
      start = i;
      break;
    }
  }

  if (start < 0) return "";

  let firstManual = start;
  for (let i = 0; i < start; i += 1) {
    const heading = headingLine(lines[i] ?? "");
    if (heading && ANY_MANUAL_HEADING.test(heading)) {
      firstManual = i;
      break;
    }
  }

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const heading = headingLine(lines[i] ?? "");
    if (heading && ANY_MANUAL_HEADING.test(heading)) {
      end = i;
      break;
    }
  }

  const prelude = lines.slice(0, firstManual).join("\n").trim();
  const section = lines.slice(start, end).join("\n").trim();
  return [prelude, section].filter(Boolean).join("\n\n---\n\n");
}

/** Extract one machine-named section from a bundled style pack.
 * Unlike the old heading fallback, failure is explicit and never returns the
 * whole pack, preventing unrelated object rules from entering a prompt. */
export function extractNamedStyleSection(pack: string, names: string[]): string | null {
  const cleaned = stripAgentScaffolding(pack);
  const lines = cleaned.split(/\r?\n/);
  const blocks = frontmatterBlocks(lines);
  for (const name of names) {
    const index = blocks.findIndex((block) => block.name === name);
    if (index < 0) continue;
    const block = blocks[index];
    if (!block) continue;
    const next = blocks[index + 1];
    const section = lines
      .slice(block.contentStart, next ? next.fmOpen : lines.length)
      .join("\n")
      .trim();
    if (section) return section;
  }
  return null;
}

/**
 * The full per-style art manual for a project's art style — i.e. the matching
 * `style-*` skill pack's instructions. This is the "visual manual" that
 * external reference loads via getArtPrompt(artStyle, "art_skills", …) and feeds to the
 * model as the system prompt when polishing an asset's image prompt.
 *
 * Returns null when the project has no art style or no pack matches, in which
 * case callers fall back to the unpolished prompt.
 */
export function styleManualForProject(db: MarkArtLandDb, projectId: string): string | null {
  const project = db
    .select({ artStyle: projects.artStyle })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const artStyle = project?.artStyle;
  if (!artStyle) return null;

  const target = normalize(artStyle);
  for (const skill of skillSource().all()) {
    if (!skill.name.startsWith("style-")) continue;
    if (normalize(skill.name.slice("style-".length)) === target) {
      return skill.instructions.trim() || null;
    }
  }
  return null;
}

export function artManualForProject(
  db: MarkArtLandDb,
  projectId: string,
  type: ArtManualAssetType,
  derivative = false,
): string | null {
  const pack = styleManualForProject(db, projectId);
  return pack ? extractArtManualSection(pack, type, derivative) : null;
}

/** The delivery aspect ratio for a project's final frames and videos. Stored on
 * the project at creation (and surfaced in the UI), but until now never threaded
 * into generation. Falls back to the product default so a blank value never
 * silently becomes the provider's 16:9. */
export function projectVideoRatio(db: MarkArtLandDb, projectId: string): string {
  const project = db
    .select({ videoRatio: projects.videoRatio })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  return project?.videoRatio?.trim() || DEFAULT_VIDEO_RATIO;
}

/**
 * The project art style's MANDATORY video visual-style tags — the visual-bible
 * layer the imported reference injects into every storyboard-frame and video prompt to anchor
 * the look (e.g. live-action "real human actors photography … non-CGI
 * non-rendered" vs "90s Japanese anime, hand-drawn cel animation …"). Without
 * these the image/video model drifts to its default (cartoon) even on a
 * live-action project.
 *
 * Parsed from the `# 视频提示词 · 视觉风格约束` section of the project's bundled
 * `style-*` pack: the backtick-wrapped tag strings of the universal-English row
 * (`通用多参模式（英文）`) and the Seedance Chinese row (`Seedance 2.0（中文）`).
 * Returns nulls when no pack/section matches; `styleManualForProject` already
 * substitutes the default pack for an empty artStyle.
 */
export function artStyleVideoTags(
  db: MarkArtLandDb,
  projectId: string,
): { english: string | null; seedanceCn: string | null } {
  const pack = styleManualForProject(db, projectId);
  return parseArtStyleVideoTags(pack);
}

/** Pure parser behind {@link artStyleVideoTags}: extract the mandatory video
 * visual-style tags from a raw `style-*` pack. Exposed so the pack contract
 * test can assert every shipped pack yields both tag rows. */
export function parseArtStyleVideoTags(pack: string | null): {
  english: string | null;
  seedanceCn: string | null;
} {
  const empty = { english: null, seedanceCn: null };
  if (!pack) return empty;

  const lines = pack.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const heading = headingLine(lines[i] ?? "");
    if (heading && /视频提示词.*视觉风格约束/.test(heading)) {
      start = i;
      break;
    }
  }
  if (start < 0) return empty;

  // Stop at the next heading so we only read this section's table.
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (headingLine(lines[i] ?? "")) {
      end = i;
      break;
    }
  }

  const tagFromRow = (label: RegExp): string | null => {
    for (let i = start + 1; i < end; i += 1) {
      const line = lines[i] ?? "";
      if (!label.test(line)) continue;
      const tag = line.match(/`([^`]+)`/)?.[1]?.trim();
      if (tag) return tag;
    }
    return null;
  };

  return {
    english: tagFromRow(/通用多参模式（英文）/),
    seedanceCn: tagFromRow(/Seedance\s*2\.0（中文）/),
  };
}

/**
 * The project art style's storyboard-frame anchors — the richer visual-bible
 * layer the imported `director_storyboard` skill injects into every final frame
 * (beyond the thin `art_storyboard_video` tag line):
 *
 * - `positive`: the English mode-B "quality lock" anchor (e.g. live-action:
 *   `live-action cinematic photography, real human skin texture … no UI
 *   elements`; 90s anime: `high-quality 90s anime style, clear line art …`).
 *   Appended to the frame prompt to pin the medium and quality.
 * - `negative`: the English mode-B negative template (`no 3D render, no CGI, no
 *   2D cartoon, no anime …`). The strongest lever against style drift; only
 *   reaches providers that accept a negative prompt (ComfyUI, some video APIs).
 *
 * Parsed from the pack's `固定风格锚定词` (quality-lock `模式B（英文）——默认：`
 * row) and `负向词模板` (`模式B（英文）：` row). Returns nulls when the pack or a
 * section is missing.
 */
export function artStyleAnchors(
  db: MarkArtLandDb,
  projectId: string,
): { positive: string | null; negative: string | null } {
  const pack = styleManualForProject(db, projectId);
  return parseArtStyleAnchors(pack);
}

/** Pure parser behind {@link artStyleAnchors}: extract the mode-B English
 * quality-lock positive anchor and negative template from a raw `style-*` pack.
 * Exposed so the pack contract test can assert every shipped pack yields both. */
export function parseArtStyleAnchors(pack: string | null): {
  positive: string | null;
  negative: string | null;
} {
  const empty = { positive: null, negative: null };
  if (!pack) return empty;
  const lines = pack.split(/\r?\n/);

  // The non-empty line following the first line matching `marker`, optionally
  // only searching at/after the line matching `after`.
  const lineAfter = (marker: RegExp, after?: RegExp): string | null => {
    let from = 0;
    if (after) {
      const idx = lines.findIndex((l) => after.test(l));
      if (idx < 0) return null;
      from = idx;
    }
    for (let i = from; i < lines.length; i += 1) {
      if (!marker.test(lines[i] ?? "")) continue;
      for (let j = i + 1; j < lines.length; j += 1) {
        const text = (lines[j] ?? "").trim();
        if (!text || isFence(text)) continue; // some packs wrap the value in ```…```
        return text;
      }
    }
    return null;
  };

  // The English mode-B default quality-lock anchor. Two authored layouts exist:
  //   A) one line "模式B（英文）——默认：" then the value (most packs)
  //   B) a "模式B（英文）" heading, then a "默认…：" label line, then the value
  //      (e.g. mature-urban-romance: "### 模式B（英文）" / "默认：" / value)
  const positive = lineAfter(/模式B（英文）\s*[—-]+\s*默认\s*[:：]/) ?? modeBDefaultPositive(lines);

  return {
    positive,
    negative: lineAfter(/模式B（英文）：/, /负向词模板/),
  };
}

/** Layout B of the mode-B default positive anchor: a standalone `模式B（英文）`
 * marker (often a `### ` heading), followed by a `默认…：` label line, followed
 * by the English anchor value. Skips the negative marker (`模式B（英文）：`). */
function modeBDefaultPositive(lines: string[]): string | null {
  for (let i = 0; i < lines.length; i += 1) {
    const head = (lines[i] ?? "").trim();
    if (!/模式B（英文）/.test(head)) continue;
    if (/模式B（英文）\s*[:：]/.test(head)) continue; // negative marker, not a mode heading
    for (let j = i + 1; j < lines.length; j += 1) {
      const label = (lines[j] ?? "").trim();
      if (/^(模式|负向词模板|#{1,6}\s)/.test(label)) break; // next block — no default here
      if (/^默认.*[:：]\s*$/.test(label)) {
        for (let k = j + 1; k < lines.length; k += 1) {
          const value = (lines[k] ?? "").trim();
          if (!value || isFence(value)) continue;
          return value;
        }
      }
    }
  }
  return null;
}

/**
 * A concise visual-style fragment for a project's bound director style, to
 * prepend to video prompts (the `styleFragment` slot of buildVideoPrompt).
 * Reconnects style to video generation without disturbing the per-model
 * prompt formats. Returns null when no director style is bound.
 */
export function directorStyleFragment(db: MarkArtLandDb, projectId: string): string | null {
  const project = db
    .select({ directorStyleId: projects.directorStyleId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const styleId = project?.directorStyleId;
  if (!styleId) return null;
  const style = db
    .select({ promptFragment: directorStyles.promptFragment })
    .from(directorStyles)
    .where(eq(directorStyles.id, styleId))
    .get();
  return style?.promptFragment?.trim() || null;
}

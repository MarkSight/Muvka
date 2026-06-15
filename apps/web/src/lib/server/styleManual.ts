import { type MarkArtLandDb, directorStyles, projects } from "@markartland/db";
import { eq } from "drizzle-orm";
import { skillSource } from "./skills";

/** Loosely compare identifiers across the artStyle ↔ skill-name slug gap
 * (e.g. "2d_flat_design" vs "style-2-d-flat-design"): drop everything but
 * lowercase letters and digits so separator/hyphenation differences vanish. */
const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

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

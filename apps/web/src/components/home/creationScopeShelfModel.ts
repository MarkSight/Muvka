/**
 * Creation scope shelf model (首页会话式生成与项目选择 D-003/D-004/D-013, T-E06-F04-034).
 *
 * Pure logic only — ordering, truncation, accessibility filtering, selection
 * permission and the locked-chip label live here so `CreationScopeShelf` stays
 * a props-driven component and never mutates a committed session's scope.
 */

import type { CreationScopeSelection } from "@markartland/shared";

export interface ScopeShelfProject {
  id: string;
  name: string;
  /**
   * Raw scenario id the card renders its scene label from and resolves its
   * "enter project" route with (`projectEntryHref`). Kept raw so the shelf
   * never duplicates the registry's entry-stage resolution.
   */
  projectType: string;
  sceneLabel: string;
  latestActivityAt: number;
  accessible: boolean;
}

/** D-003: at most 4 recent project cards next to the fixed private card. */
export const SCOPE_SHELF_MAX_PROJECT_CARDS = 4;

/**
 * D-003: order recent projects by most recent activity (stable id tiebreak).
 * Rows without an id or a display name are malformed and dropped — they can
 * never be rendered, selected or used as a chip label.
 */
export function orderRecentProjects(projects: readonly ScopeShelfProject[]): ScopeShelfProject[] {
  return projects
    .filter((project) => project.id.trim() !== "" && project.name.trim() !== "")
    .sort((a, b) => {
      if (a.latestActivityAt !== b.latestActivityAt) return b.latestActivityAt - a.latestActivityAt;
      if (a.id !== b.id) return a.id < b.id ? 1 : -1;
      return 0;
    });
}

/**
 * D-013: only accessible projects may back a scope selection. Inaccessible
 * rows stay visible as disabled cards (with a reason) but never count as
 * selectable targets or trusted chip labels.
 */
export function accessibleProjects(projects: readonly ScopeShelfProject[]): ScopeShelfProject[] {
  return orderRecentProjects(projects).filter((project) => project.accessible);
}

/** The card list: ordered recent projects truncated to the D-003 maximum. */
export function scopeShelfCards(
  projects: readonly ScopeShelfProject[],
  max: number = SCOPE_SHELF_MAX_PROJECT_CARDS,
): ScopeShelfProject[] {
  return orderRecentProjects(projects).slice(0, Math.max(0, max));
}

/**
 * D-004: the private scope is always permitted; a project scope requires the
 * project to exist in the shelf data AND to be accessible. Switching scope is
 * always an uncommitted-session operation — the component only reports the
 * selection and the parent decides the fork semantics.
 */
export function isSelectionPermitted(
  selection: CreationScopeSelection,
  projects: readonly ScopeShelfProject[],
): boolean {
  if (selection.kind === "private") return true;
  return accessibleProjects(projects).some((project) => project.id === selection.projectId);
}

export type ScopeChipContent =
  | { kind: "private" }
  | { kind: "project"; projectId: string; label: string };

/**
 * D-003: after the first submission the shelf collapses into a read-only chip
 * showing "私人创作" or the project name. A project row that has since
 * disappeared from the shelf data falls back to the raw projectId — the chip
 * never invents a name and never hides which scope the session is locked to.
 */
export function scopeChipContent(
  selection: CreationScopeSelection,
  projects: readonly ScopeShelfProject[],
): ScopeChipContent {
  if (selection.kind === "private") return { kind: "private" };
  const row = orderRecentProjects(projects).find((project) => project.id === selection.projectId);
  return {
    kind: "project",
    projectId: selection.projectId,
    label: row?.name ?? selection.projectId,
  };
}

/** Locale-neutral UTC date (YYYY-MM-DD) for the "last active" card line. */
export function formatActivityDate(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp < 0) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${date.getUTCFullYear()}-${month}-${day}`;
}

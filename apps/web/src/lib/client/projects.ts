/**
 * Single authoritative projects client owner (D-007, D-008, D-016).
 *
 * Every consumer that reads the `/api/projects` list reads from the same cache
 * key so the home-page shelf and the `/projects` page stay consistent.
 * Mutations invalidate through the shared `invalidateProjectSummaries` helper.
 *
 * `projectType` is resolved through the scenario registry for display, never
 * exposed as raw text (D-016).
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { scenarioDisplayName } from "@/lib/scenarios/display";
import { DEFAULT_ENTRY_STAGE_ID, getScenario } from "@/lib/scenarios/registry";

// ---------------------------------------------------------------------------
// DTO — aligns with the /api/projects GET response items
// ---------------------------------------------------------------------------

/** A single project row from GET /api/projects. */
export interface ProjectSummaryDto {
  id: string;
  name: string;
  intro: string;
  projectType: string;
  genre: string;
  artStyle: string;
  episodeCount: number;
  episodeDurationSec: number;
  videoRatio: string;
  imageQuality: string;
  deletedAt: number;
  updatedAt: number;
}

/** Wire shape of GET /api/projects. */
export interface ProjectListResponse {
  projects: ProjectSummaryDto[];
  trashedProjects: ProjectSummaryDto[];
}

// ---------------------------------------------------------------------------
// Cache key — single authoritative identity for the /api/projects list
// ---------------------------------------------------------------------------

export const projectSummariesKey = ["projects"] as const;

// ---------------------------------------------------------------------------
// Query options factory
// ---------------------------------------------------------------------------

export function projectSummariesQueryOptions() {
  return {
    queryKey: projectSummariesKey,
    queryFn: () => api<ProjectListResponse>("/api/projects"),
  } as const;
}

// ---------------------------------------------------------------------------
// Cross-page navigation intent (D-008)
// ---------------------------------------------------------------------------

export type ProjectListMode = "browse" | "search" | "create";

/**
 * Build an absolute URL path to the projects page with the given intent.
 *
 * - `browse` → `/projects` (plain listing)
 * - `search` → `/projects?q=<query>` (projects page with search focused)
 * - `create` → `/projects?create=1` (projects page with create form expanded)
 *
 * Query strings longer than 200 characters are silently truncated.
 */
export function projectListHref(options: {
  mode: ProjectListMode;
  query?: string;
}): string {
  const { mode, query } = options;

  switch (mode) {
    case "browse":
      return "/projects";
    case "search": {
      const q = (query ?? "").trim().slice(0, 200);
      const params = new URLSearchParams(q ? { q } : { search: "1" });
      return `/projects?${params.toString()}`;
    }
    case "create":
      return "/projects?create=1";
  }
}

/**
 * Intent parsed from a projects-page URL search string (D-008 consumer side).
 *
 * `mode` mirrors `ProjectListMode`; `query` is the normalized search term
 * (trimmed, max 200 chars — the same normalization `projectListHref` applies,
 * so `parseProjectListIntent(projectListHref(intent))` round-trips).
 */
export interface ProjectListIntent {
  mode: ProjectListMode;
  query: string;
}

/**
 * Parse `/projects` intent from a URL search string.
 *
 * - `?create=1`  → `{ mode: "create" }` — open the create form
 * - `?q=<text>`  → `{ mode: "search", query: <text> }` — filter + focus search
 * - `?search=1`  → `{ mode: "search", query: "" }` — focus search only
 * - anything else → `{ mode: "browse", query: "" }`
 *
 * Both `"?q=x"` and `"q=x"` are accepted. `create` wins when a link carries
 * both intents; the query is still returned so the form and the filter agree.
 */
export function parseProjectListIntent(search: string): ProjectListIntent {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const query = (params.get("q") ?? "").trim().slice(0, 200);
  if (params.get("create") === "1") return { mode: "create", query };
  if (query.length > 0 || params.get("search") === "1") return { mode: "search", query };
  return { mode: "browse", query: "" };
}

// ---------------------------------------------------------------------------
// Scenario-based display name (D-016)
// ---------------------------------------------------------------------------

/**
 * Resolve a display-friendly name for a project's scenario type.
 *
 * `projectType` is a scenario id and is **never** shown directly as raw text;
 * this function projects it through the scenario registry so the user sees a
 * friendly, localized name.
 *
 * @param projectType - The raw scenario id (e.g. `"comic_drama"`).
 * @param t           - Optional i18n dictionary for localized lookup.
 * @returns The display-friendly scenario name.
 */
export function projectTypeDisplayName(
  projectType: string,
  t?: Record<string, string | undefined>,
): string {
  const scenario = getScenario(projectType);
  if (t) {
    return scenarioDisplayName(scenario, t);
  }
  return scenario.name;
}

// ---------------------------------------------------------------------------
// Project entry route (single owner)
// ---------------------------------------------------------------------------

/**
 * Resolve the landing route for a project: `/p/<projectId>/<entryStage>`.
 *
 * The entry stage comes from the scenario registry (`entryStageId`), falling
 * back to `DEFAULT_ENTRY_STAGE_ID` for deleted/unknown scenario types — the
 * same resolution the `/projects` listing uses. This is the single owner for
 * "enter a project" hrefs so the home scope shelf, the projects page card and
 * the create-project redirect can never disagree about where a project opens.
 *
 * Both path segments are URL-encoded: a project id or scenario id containing
 * reserved characters must not be able to break out of its segment.
 */
export function projectEntryHref(projectId: string, projectType: string): string {
  const scenario = getScenario(projectType);
  const stage =
    scenario.entryStageId && scenario.entryStageId.trim() !== ""
      ? scenario.entryStageId
      : DEFAULT_ENTRY_STAGE_ID;
  return `/p/${encodeURIComponent(projectId)}/${encodeURIComponent(stage)}`;
}

// ---------------------------------------------------------------------------
// React hook
// ---------------------------------------------------------------------------

export function useProjectSummaries() {
  return useQuery(projectSummariesQueryOptions());
}

// ---------------------------------------------------------------------------
// Mutation invalidation
// ---------------------------------------------------------------------------

export function invalidateProjectSummaries(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: projectSummariesKey });
}

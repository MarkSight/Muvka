import { z } from "zod";

export const ProjectChangeDomain = z.enum([
  "novels",
  "story_bible",
  "novel_memory",
  "chapters",
  "chapter_events",
  "character_bios",
  "worldbuilding",
  "episode_outlines",
  "script_workspace",
  "script_episodes",
  "episode_workspace",
  "assets",
  "derived_assets",
  "storyboards",
  "video_tracks",
  "promo_batches",
  "creative_memory",
  "tasks",
  "agent_history",
  "episode_revision",
  "review_annotations",
]);
export type ProjectChangeDomain = z.infer<typeof ProjectChangeDomain>;

export const ProjectChange = z.object({
  domain: ProjectChangeDomain,
  projectId: z.string(),
  scriptEpisodeId: z.string().optional(),
  workspaceKind: z.string().optional(),
  objectId: z.string().optional(),
});
export type ProjectChange = z.infer<typeof ProjectChange>;

export function projectChange(
  domain: ProjectChangeDomain,
  target: Omit<ProjectChange, "domain">,
): ProjectChange {
  return { domain, ...target };
}

export function projectChangeResult<T extends Record<string, unknown>>(
  changes: ProjectChange[],
  result?: T,
): T & { changes: ProjectChange[] } {
  return { ...(result ?? ({} as T)), changes: dedupeProjectChanges(changes) };
}

export function collectProjectChanges(value: unknown): ProjectChange[] {
  const out: ProjectChange[] = [];
  const visit = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const parsed = ProjectChange.safeParse(item);
    if (parsed.success) {
      out.push(parsed.data);
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    const record = item as Record<string, unknown>;
    if (Array.isArray(record.changes)) {
      for (const child of record.changes) visit(child);
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === "changes") continue;
      visit(child);
    }
  };
  visit(value);
  return dedupeProjectChanges(out);
}

function dedupeProjectChanges(changes: ProjectChange[]): ProjectChange[] {
  const seen = new Set<string>();
  const out: ProjectChange[] = [];
  for (const change of changes) {
    const key = [
      change.domain,
      change.projectId,
      change.scriptEpisodeId ?? "",
      change.workspaceKind ?? "",
      change.objectId ?? "",
    ].join("\0");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(change);
  }
  return out;
}

export type ProjectWarmupTarget =
  | { type: "route"; url: string }
  | { queryKey: unknown[]; type: "api"; url: string };

const STAGE_API_TARGETS: Record<string, (projectId: string) => ProjectWarmupTarget[]> = {
  canvas: (p) => [
    { type: "api", queryKey: ["episodes", p], url: `/api/projects/${p}/episodes` },
    { type: "api", queryKey: ["assets-summary", p], url: `/api/projects/${p}/assets?view=summary` },
    { type: "api", queryKey: ["tracks-summary", p], url: `/api/projects/${p}/tracks?view=summary` },
  ],
  production: (p) => [
    { type: "api", queryKey: ["episodes", p], url: `/api/projects/${p}/episodes` },
    { type: "api", queryKey: ["assets-summary", p], url: `/api/projects/${p}/assets?view=summary` },
  ],
  assets: (p) => [
    { type: "api", queryKey: ["assets-summary", p], url: `/api/projects/${p}/assets?view=summary` },
  ],
  novel: (p) => [
    { type: "api", queryKey: ["chapters", p], url: `/api/projects/${p}/chapters?view=summary` },
    { type: "api", queryKey: ["novel-bible", p], url: `/api/projects/${p}/novel/bible` },
  ],
  tasks: (p) => [{ type: "api", queryKey: ["tasks", p], url: `/api/projects/${p}/tasks` }],
  agent: (p) => [{ type: "api", queryKey: ["overview", p], url: `/api/projects/${p}/overview` }],
  skills: () => [{ type: "api", queryKey: ["skills"], url: "/api/skills" }],
};

export function projectWarmupTargets(projectId: string, stageIds: string[]): ProjectWarmupTarget[] {
  const targets: ProjectWarmupTarget[] = [];
  const seen = new Set<string>();
  const add = (target: ProjectWarmupTarget) => {
    const key = `${target.type}:${target.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(target);
  };

  for (const stageId of stageIds) {
    add({ type: "route", url: `/p/${projectId}/${stageId}` });
    for (const target of STAGE_API_TARGETS[stageId]?.(projectId) ?? []) add(target);
  }
  add({ type: "api", queryKey: ["connections"], url: "/api/status/connections" });
  return targets;
}

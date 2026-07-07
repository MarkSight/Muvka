export type ProjectWarmupTarget =
  | { type: "route"; url: string }
  | { queryKey: unknown[]; type: "api"; url: string; cacheRole?: "page" | "summary" | "global" };

const STAGE_API_TARGETS: Record<string, (projectId: string) => ProjectWarmupTarget[]> = {
  canvas: (p) => [
    {
      type: "api",
      cacheRole: "page",
      queryKey: ["episodes", p],
      url: `/api/projects/${p}/episodes`,
    },
    {
      type: "api",
      cacheRole: "summary",
      queryKey: ["assets-summary", p],
      url: `/api/projects/${p}/assets?view=summary`,
    },
    {
      type: "api",
      cacheRole: "summary",
      queryKey: ["tracks-summary", p],
      url: `/api/projects/${p}/tracks?view=summary`,
    },
  ],
  production: (p) => [
    {
      type: "api",
      cacheRole: "page",
      queryKey: ["episodes", p],
      url: `/api/projects/${p}/episodes`,
    },
    {
      type: "api",
      cacheRole: "summary",
      queryKey: ["assets-summary", p],
      url: `/api/projects/${p}/assets?view=summary`,
    },
  ],
  assets: (p) => [
    { type: "api", cacheRole: "page", queryKey: ["assets", p], url: `/api/projects/${p}/assets` },
  ],
  novel: (p) => [
    {
      type: "api",
      cacheRole: "summary",
      queryKey: ["chapters-summary", p],
      url: `/api/projects/${p}/chapters?view=summary`,
    },
    {
      type: "api",
      cacheRole: "page",
      queryKey: ["bible", p],
      url: `/api/projects/${p}/novel/bible`,
    },
  ],
  tasks: (p) => [
    { type: "api", cacheRole: "page", queryKey: ["tasks", p], url: `/api/projects/${p}/tasks` },
  ],
  agent: (p) => [
    {
      type: "api",
      cacheRole: "page",
      queryKey: ["overview", p],
      url: `/api/projects/${p}/overview`,
    },
  ],
  skills: () => [{ type: "api", cacheRole: "page", queryKey: ["skills"], url: "/api/skills" }],
};

export function projectStagePrimaryWarmupTarget(
  projectId: string,
  stageId: string,
): Extract<ProjectWarmupTarget, { type: "api" }> | null {
  return (
    STAGE_API_TARGETS[stageId]?.(projectId).find(
      (target): target is Extract<ProjectWarmupTarget, { type: "api" }> =>
        target.type === "api" && target.cacheRole === "page",
    ) ?? null
  );
}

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
  add({
    type: "api",
    cacheRole: "global",
    queryKey: ["connections"],
    url: "/api/status/connections",
  });
  return targets;
}

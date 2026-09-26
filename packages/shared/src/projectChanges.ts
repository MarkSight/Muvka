/**
 * 项目变更事件的共享格式；生产方可嵌套返回事件，消费方统一收集去重。
 */
import { z } from "zod";

/** 需要触发下游刷新或失效处理的项目数据域。 */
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
/** 域枚举解析后的项目变更类型。 */
export type ProjectChangeDomain = z.infer<typeof ProjectChangeDomain>;

/** 一条变更通知；定位字段只在对应数据域需要时提供。 */
export const ProjectChange = z.object({
  domain: ProjectChangeDomain,
  /** 事件所属项目，用于下游按项目隔离刷新。 */
  projectId: z.string(),
  /** 涉及具体剧集时提供；未提供表示该域的项目级变化。 */
  scriptEpisodeId: z.string().optional(),
  /** 涉及某类工作区时提供，用于缩小失效范围。 */
  workspaceKind: z.string().optional(),
  /** 事件指向单个业务对象时提供。 */
  objectId: z.string().optional(),
});
/** 通过 ProjectChange schema 校验后的变更通知。 */
export type ProjectChange = z.infer<typeof ProjectChange>;

/** 将域与目标合并为一条变更记录，避免调用方重复拼装对象。 */
export function projectChange(
  domain: ProjectChangeDomain,
  target: Omit<ProjectChange, "domain">,
): ProjectChange {
  return { domain, ...target };
}

/** 将变更列表附加到结果并按目标身份去重；省略 result 时只返回 changes，`changes` 键覆盖 result 中的同名键。 */
export function projectChangeResult<T extends Record<string, unknown>>(
  changes: ProjectChange[],
  result?: T,
): T & { changes: ProjectChange[] } {
  return { ...(result ?? ({} as T)), changes: dedupeProjectChanges(changes) };
}

/**
 * 从任意嵌套结果中收集有效变更；无效对象不阻断其他事件的提取。
 * 结果按身份去重并保留首次出现的顺序；对象内部只在 `changes` 数组和其余键上各递归一次。
 */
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
    // changes 已单独遍历，跳过该键以免重复递归同一批事件。
    for (const [key, child] of Object.entries(record)) {
      if (key === "changes") continue;
      visit(child);
    }
  };
  visit(value);
  return dedupeProjectChanges(out);
}

/** 按域、项目及可选目标字段去重，保留首次出现的顺序。 */
function dedupeProjectChanges(changes: ProjectChange[]): ProjectChange[] {
  const seen = new Set<string>();
  const out: ProjectChange[] = [];
  for (const change of changes) {
    // 用 NUL 拼接身份字段：字段值里不会出现该字符，避免不同组合拼出同一个键。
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

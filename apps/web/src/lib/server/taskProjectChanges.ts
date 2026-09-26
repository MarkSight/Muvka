import { type ProjectChange, projectChange } from "@markartland/shared";

/**
 * 任务变更只是触发项目级查询失效的信号；具体刷新哪些活动项目查询由客户端失效所有者决定。
 * 返回固定的一条 `tasks` 域变更，只带 projectId，不带对象 id。
 */
export function taskProjectChanges(projectId: string): ProjectChange[] {
  return [projectChange("tasks", { projectId })];
}

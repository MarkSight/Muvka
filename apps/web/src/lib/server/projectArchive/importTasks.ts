/**
 * 项目包导入 / 克隆任务入队（D-1112）：clone 路由与 commit 路由共用的唯一入队口。
 *
 * 数据通道：路由建好导入项目壳后 → `enqueueProjectArchiveImport` → 任务中心的 `project_archive_import` 任务行；
 * worker 是 `importArchive.ts:runProjectArchiveImport`（注册在后续节点）。
 * 不变量：入队前先过任务入口门禁（只允许页面路由创建）；互斥键由调度策略按 `project-import:<projectId>` 给出，
 * 这里不重复声明；每个项目壳只有一条导入任务，所以用 `create` 而不是判重复用。
 */
import type { TaskCenter, TaskRow } from "@muvka/tasks";
import { assertTaskEntrypoint } from "../taskCreationPolicy";

/** 导入来源：暂存包的 data ref，或克隆的源项目 id。 */
export type ProjectArchiveImportSource =
  | { kind: "archive"; stagedPath: string }
  | { kind: "clone"; sourceProjectId: string };

/** 为导入项目壳入队一条导入任务；入口门禁不通过时抛错。 */
export function enqueueProjectArchiveImport(
  taskCenter: TaskCenter,
  input: { projectId: string; ownerUserId: string; source: ProjectArchiveImportSource },
): TaskRow {
  assertTaskEntrypoint("project_archive_import", "page_route");
  return taskCenter.create({
    projectId: input.projectId,
    type: "project_archive_import",
    relatedObject: { kind: "project", id: input.projectId },
    payload: { ownerUserId: input.ownerUserId, source: input.source },
  });
}

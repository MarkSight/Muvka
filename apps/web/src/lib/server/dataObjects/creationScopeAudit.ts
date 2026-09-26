/**
 * `tasks` / `media_candidates` 上 projectId 兼容投影的一致性审计与显式修复入口。
 *
 * 设计来源：`docs/designs/2026-09-11-首页会话式生成与项目选择.md`（D-022）；
 * backlog 任务 T-E02-F05-009。
 * 数据通道：`scopeId` 是查询真相，`projectId` 是兼容期投影列；本模块检测投影与
 * `creation_scopes` 之间的缺失、错配与孤儿，并提供修复入口。
 *
 * 硬性边界：
 * - {@link auditCreationScopeProjection} 纯只读，不写任何一行；
 * - 读路径（GET 路由、查询命令、`requireProject` 等）禁止调用
 *   {@link repairCreationScopeProjection}——修复只能由显式运维命令触发，
 *   绝不在读请求里静默修复；
 * - 修复只重推导 `scope_id`：不改 owner、不建也不删 scope 行、不绕过 `requireProject`；
 *   孤儿与不可解析行不会被修复，只能由人工或迁移处理；
 * - 期望 scopeId 一律按 `kind='project' AND project_id = 行 projectId` 查询推导，
 *   不假设 `scs-proj-<projectId>` 这类确定性 id 格式。
 *
 * 报告用本文件的 plain 类型而不是 `contracts.ts` 的 `DomainResult`：后者的
 * ok/changes/version 语义面向 `OperationContext` 命令流，而审计是只读诊断，既没有操作
 * 上下文也没有项目变更，套那个形状只会制造噪音。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描，
 * 注释里不得出现调用形态的表写入。
 */

import {
  type MarkArtLandDb,
  creationScopes,
  mediaCandidates,
  projects,
  tasks,
} from "@markartland/db";
import { now } from "@markartland/shared";
import { asc, eq } from "drizzle-orm";

/** 携带 projectId 兼容投影的表；修复函数只处理这两张表。 */
export type CreationScopeProjectionTable = "tasks" | "media_candidates";

/** 一条投影异常记录。expectedScopeId 为 null 表示期望 scope 暂不可推导。 */
export interface CreationScopeProjectionIssue {
  table: CreationScopeProjectionTable;
  rowId: string;
  projectId: string;
  scopeId: string | null;
  expectedScopeId: string | null;
}

/** 各类问题的计数；与同名字段数组一一对应，供调用方快速判断有无问题。 */
export interface CreationScopeProjectionCounts {
  /** 扫描的 tasks 行数。 */
  tasksScanned: number;
  /** 扫描的 media_candidates 行数。 */
  mediaCandidatesScanned: number;
  missing: number;
  mismatched: number;
  danglingScope: number;
  unresolvableProject: number;
}

/** 一次审计的完整结果；四类问题数组互不重叠，每行只归入最基础的一类。 */
export interface CreationScopeProjectionReport {
  /** 审计时间（epoch 毫秒）。 */
  checkedAt: number;
  /** projectId 可解析到 projects 行，但 scope_id 为 NULL。 */
  missing: CreationScopeProjectionIssue[];
  /** scope_id 非空、目标 scope 行存在，但不是该项目当前的 project scope。 */
  mismatched: CreationScopeProjectionIssue[];
  /** scope_id 非空但指向不存在的 scope 行（孤儿投影）。 */
  danglingScope: CreationScopeProjectionIssue[];
  /** projectId 为空串或 projects 表无对应行（含被硬删）。 */
  unresolvableProject: CreationScopeProjectionIssue[];
  counts: CreationScopeProjectionCounts;
}

/** 修复结果：本次改了多少行，以及修复后仍存在的问题（只读报告）。 */
export interface CreationScopeProjectionRepairResult {
  /** 本次实际重推导 scope_id 的行数。 */
  repaired: number;
  /** 修复后的新一轮审计报告（只读，可继续展示残留问题）。 */
  remaining: CreationScopeProjectionReport;
}

/** 审计只关心这三列；两张表各查一次，避免逐行回查。 */
interface ProjectionRow {
  id: string;
  projectId: string;
  scopeId: string | null;
}

/**
 * 只读审计 tasks / media_candidates 的 projectId→scopeId 兼容投影。
 *
 * 分类口径（每行只归入最基础的一类）：
 * 1. unresolvableProject：projectId 为空串或 projects 行不存在；该行无法重新
 *    归属，即使投影同时悬空或指向别的 scope 也只归入本类。
 * 2. missing：projectId 可解析到 projects 行但 scope_id 为 NULL。expectedScopeId
 *    为 NULL 表示该项目连 project scope 行都没有（迁移在建 scope 前中断）。
 * 3. danglingScope：scope_id 非空但目标 scope 行已不存在。
 * 4. mismatched：scope_id 非空、目标 scope 行存在，但不是该项目当前的
 *    project scope（指向别的项目或私人 scope）。
 */
export function auditCreationScopeProjection(db: MarkArtLandDb): CreationScopeProjectionReport {
  const projectIds = new Set(
    db
      .select({ id: projects.id })
      .from(projects)
      .all()
      .map((row) => row.id),
  );
  const scopes = db
    .select({
      id: creationScopes.id,
      kind: creationScopes.kind,
      projectId: creationScopes.projectId,
    })
    .from(creationScopes)
    .all();
  const scopeById = new Map(scopes.map((scope) => [scope.id, scope]));
  // 期望 scope 只按「kind='project' 且 project_id 匹配」推导，不假设 id 格式。
  const expectedScopeIdByProject = new Map<string, string>();
  for (const scope of scopes) {
    if (scope.kind === "project" && scope.projectId !== null) {
      expectedScopeIdByProject.set(scope.projectId, scope.id);
    }
  }

  const missing: CreationScopeProjectionIssue[] = [];
  const mismatched: CreationScopeProjectionIssue[] = [];
  const danglingScope: CreationScopeProjectionIssue[] = [];
  const unresolvableProject: CreationScopeProjectionIssue[] = [];

  // 每行只归入一类，判断顺序即优先级：项目先能解析，再看投影是否缺失、悬空、错配。
  const collect = (table: CreationScopeProjectionTable, rows: ProjectionRow[]): void => {
    for (const row of rows) {
      const issue: CreationScopeProjectionIssue = {
        table,
        rowId: row.id,
        projectId: row.projectId,
        scopeId: row.scopeId,
        expectedScopeId: null,
      };
      if (row.projectId === "" || !projectIds.has(row.projectId)) {
        unresolvableProject.push(issue);
        continue;
      }
      const expectedScopeId = expectedScopeIdByProject.get(row.projectId) ?? null;
      issue.expectedScopeId = expectedScopeId;
      if (row.scopeId === null) {
        missing.push(issue);
        continue;
      }
      const target = scopeById.get(row.scopeId);
      if (!target) {
        danglingScope.push(issue);
        continue;
      }
      if (target.kind !== "project" || target.projectId !== row.projectId) {
        mismatched.push(issue);
      }
      // 其余情况：投影正指向该项目当前的 project scope，视为一致，不报。
    }
  };

  const taskRows = db
    .select({ id: tasks.id, projectId: tasks.projectId, scopeId: tasks.scopeId })
    .from(tasks)
    .orderBy(asc(tasks.id))
    .all();
  const candidateRows = db
    .select({
      id: mediaCandidates.id,
      projectId: mediaCandidates.projectId,
      scopeId: mediaCandidates.scopeId,
    })
    .from(mediaCandidates)
    .orderBy(asc(mediaCandidates.id))
    .all();
  collect("tasks", taskRows);
  collect("media_candidates", candidateRows);

  return {
    checkedAt: now(),
    missing,
    mismatched,
    danglingScope,
    unresolvableProject,
    counts: {
      tasksScanned: taskRows.length,
      mediaCandidatesScanned: candidateRows.length,
      missing: missing.length,
      mismatched: mismatched.length,
      danglingScope: danglingScope.length,
      unresolvableProject: unresolvableProject.length,
    },
  };
}

/**
 * 显式修复入口（供运维命令调用）。
 *
 * 只重推导「缺失」与「错配」两类里期望 scope 可推导的那些行的 `scope_id`，口径与
 * `migrate.ts` 的回填一致（`kind='project'` + `project_id` 查询，不代建 scope）。
 * 修复在单个事务里逐行改，只动 `scope_id` 一列；第二次调用 `repaired` 为 0，幂等。
 * scope 行本身缺失（迁移中断）的行无法修复，孤儿与不可解析行一律不动，都留在
 * `remaining` 里可见。
 *
 * 禁止在任何读路径调用本函数；修复只能由显式运维命令触发。
 */
export function repairCreationScopeProjection(
  db: MarkArtLandDb,
): CreationScopeProjectionRepairResult {
  const report = auditCreationScopeProjection(db);
  // 先审计再修：只处理本轮真的被判定为 missing/mismatched 且能算出期望 scope 的行。
  const repairable = [...report.missing, ...report.mismatched].filter(
    (issue): issue is CreationScopeProjectionIssue & { expectedScopeId: string } =>
      issue.expectedScopeId !== null,
  );
  let repaired = 0;
  db.transaction((tx) => {
    for (const issue of repairable) {
      const updated =
        issue.table === "tasks"
          ? tx
              .update(tasks)
              .set({ scopeId: issue.expectedScopeId })
              .where(eq(tasks.id, issue.rowId))
              .run()
          : tx
              .update(mediaCandidates)
              .set({ scopeId: issue.expectedScopeId })
              .where(eq(mediaCandidates.id, issue.rowId))
              .run();
      repaired += updated.changes;
    }
  });
  return { repaired, remaining: auditCreationScopeProjection(db) };
}

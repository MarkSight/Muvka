import {
  type MarkArtLandDb,
  creationScopes,
  mediaCandidates,
  projects,
  tasks,
} from "@markartland/db";
import { now } from "@markartland/shared";
import { asc, eq } from "drizzle-orm";

/**
 * D-022 projectId 兼容投影一致性审计
 * （设计来源：docs/designs/2026-09-11-首页会话式生成与项目选择.md D-022；
 * backlog 任务 T-E02-F05-009）。
 *
 * tasks.projectId / mediaCandidates.projectId 是兼容期投影列，查询真相是
 * scopeId；本文件负责检测投影与 creation_scopes 之间的缺失、错配和孤儿，
 * 并提供显式修复入口。
 *
 * 硬性边界：
 * - auditCreationScopeProjection 纯只读，不写任何一行；
 * - 读路径（GET 路由、查询命令、requireProject 等）禁止调用
 *   repairCreationScopeProjection——修复只能由显式运维命令触发，
 *   绝不在读请求里静默修复；
 * - 修复只重推导 scope_id 投影：不改 owner、不创建/删除 scope 行、
 *   不绕过 requireProject；孤儿与不可解析行不会被修复，只能由人工或迁移处理；
 * - 期望 scopeId 一律按 kind='project' AND project_id = 行 projectId 查询推导，
 *   不假设 'scs-proj-<projectId>' 这类确定性 id 格式。
 *
 * 报告使用本文件的 plain 类型而非 contracts.ts 的 DomainResult：DomainResult
 * 面向 OperationContext 命令流（ok/changes/version 语义），而审计是只读诊断，
 * 没有操作上下文与项目变更语义，套用该形状只会制造噪音。
 */

/** 携带 projectId 兼容投影的表。修复函数只处理这两张表。 */
export type CreationScopeProjectionTable = "tasks" | "media_candidates";

/** 一条投影异常记录。expectedScopeId 为 null 表示期望 scope 暂不可推导。 */
export interface CreationScopeProjectionIssue {
  table: CreationScopeProjectionTable;
  rowId: string;
  projectId: string;
  scopeId: string | null;
  expectedScopeId: string | null;
}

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

export interface CreationScopeProjectionRepairResult {
  /** 本次实际重推导 scope_id 的行数。 */
  repaired: number;
  /** 修复后的新一轮审计报告（只读，可继续展示残留问题）。 */
  remaining: CreationScopeProjectionReport;
}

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
 * 显式修复入口（供运维命令调用）：只把「缺失」与「错配」且期望 scope 可推导的
 * 行的 scope_id 重推导为该项目当前的 project scope（与 migrate.ts 回填语义一致，
 * 按 kind='project' + project_id 查询，不代建 scope）。scope 行本身缺失（迁移
 * 中断）的行无法修复，留在报告中。孤儿与不可解析行一律不动，仍在 remaining
 * 中可见。重复调用幂等：第二次 repaired 为 0。
 *
 * 禁止在任何读路径调用本函数；修复只能由显式运维命令触发。
 */
export function repairCreationScopeProjection(
  db: MarkArtLandDb,
): CreationScopeProjectionRepairResult {
  const report = auditCreationScopeProjection(db);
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

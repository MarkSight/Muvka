/**
 * 技能路由的配置读写边界：列出生效行、保存（新建或按 id 覆盖）、删除。
 *
 * 数据通道：设置页 / `/api/settings/skill-routes` → 本模块 → `skill_routes` 表 → `resolver.effectiveSkillRoutes`。
 * 不变量：歧义在配置期消灭——同一 slot、同一归一条件组、同优先级且都启用的行拒绝保存（`skill_route_conflict`）；
 * 内置 id 的 DB 行是覆盖，删除即恢复内置默认。保存后即时生效（resolver 直查表，不做缓存）。
 *
 * 设计：docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md
 */
import { type MarkArtLandDb, eq, skillRoutes } from "@markartland/db";
import {
  SKILL_ROUTE_DIMENSIONS,
  type SkillRouteRow,
  type SkillRouteUpsert,
  newId,
  now,
} from "@markartland/shared";
import { skillSource } from "../skills";
import { BUILTIN_SKILL_ROUTES } from "./builtin";
import { effectiveSkillRoutes } from "./resolver";
import { SKILL_ROUTE_SLOT_DECLARATIONS, normalizeRouteValue } from "./slots";

/** 配置写操作失败的稳定错误码；对应 API 层转成 HTTP 错误。 */
export type SkillRouteConfigErrorCode =
  | "skill_route_invalid_conditions"
  | "skill_route_skill_unknown"
  | "skill_route_conflict"
  | "skill_route_not_found";

/** 配置写操作的失败返回；调用方按 `error` 分支，不抛异常。 */
export interface SkillRouteConfigError {
  error: SkillRouteConfigErrorCode;
  message: string;
}

/** 设置页用的行视图：在生效行上标出它是不是内置、是否被 DB 覆盖。 */
export interface SkillRouteSummary {
  row: SkillRouteRow;
  /** 行的 id 属于内置表。 */
  builtin: boolean;
  /** 内置 id 同时存在 DB 行（该行已被覆盖）。 */
  overridden: boolean;
}

/** 列出全部生效行并按 slot、id 排序；`overridden` 用于界面显示「恢复内置」。 */
export function listSkillRouteSummaries(db: MarkArtLandDb): SkillRouteSummary[] {
  const builtinIds = new Set(BUILTIN_SKILL_ROUTES.map((row) => row.id));
  const dbIds = new Set(
    db
      .select({ id: skillRoutes.id })
      .from(skillRoutes)
      .all()
      .map((row) => row.id),
  );
  return effectiveSkillRoutes(db)
    .map((row) => ({
      row,
      builtin: builtinIds.has(row.id),
      overridden: builtinIds.has(row.id) && dbIds.has(row.id),
    }))
    .sort((a, b) => a.row.slot.localeCompare(b.row.slot) || a.row.id.localeCompare(b.row.id));
}

/**
 * 保存（新建或按 id 覆盖，内置 id 覆盖 = shadow）。成功返回落库后的整行；失败返回错误对象，不抛。
 *
 * 三道配置期校验：条件组不可达（不在 slot 梯级里）、技能不存在、同键同优先级冲突。
 * 传入 id 时该 id 必须是已知行（内置或已存在），否则 `skill_route_not_found`；
 * `enabled` 为 false 的行跳过冲突检查（禁用行不参与匹配）。
 */
export function saveSkillRoute(
  db: MarkArtLandDb,
  input: SkillRouteUpsert & { id?: string },
): { row: SkillRouteRow } | SkillRouteConfigError {
  const declaration = SKILL_ROUTE_SLOT_DECLARATIONS[input.slot];

  // 行的非空条件集必须恰好等于该 slot 某一级的维度集，否则该行永远不可达。
  const setDimensions = SKILL_ROUTE_DIMENSIONS.filter((dimension) => input[dimension]);
  const reachable = declaration.ladder.some(
    (level) =>
      level.length === setDimensions.length &&
      level.every((dimension) => setDimensions.includes(dimension)),
  );
  if (!reachable) {
    return {
      error: "skill_route_invalid_conditions",
      message: `条件组合 [${setDimensions.join("、") || "空"}] 不在 slot ${input.slot} 的访问顺序中，该行永远不会被查到。可用层级：${declaration.ladder
        .map((level) => `[${level.join("+")}]`)
        .join(" → ")}`,
    };
  }

  const skill = skillSource().find(input.skillName);
  if (!skill) {
    return {
      error: "skill_route_skill_unknown",
      message: `技能不存在：${input.skillName}`,
    };
  }

  const id = input.id ?? newId("srt");
  if (input.id && !isKnownRouteId(db, input.id)) {
    return { error: "skill_route_not_found", message: `Skill route not found: ${input.id}` };
  }

  if (input.enabled) {
    const conflict = effectiveSkillRoutes(db).find(
      (existing) =>
        existing.id !== id &&
        existing.enabled &&
        existing.slot === input.slot &&
        existing.priority === input.priority &&
        sameConditions(existing, input),
    );
    if (conflict) {
      return {
        error: "skill_route_conflict",
        message: `Conflicts with route ${conflict.id} (→ ${conflict.skillName}) on the same key and priority; adjust the priority or disable one.`,
      };
    }
  }

  const row: SkillRouteRow = {
    id,
    slot: input.slot,
    projectType: input.projectType ?? null,
    targetKind: input.targetKind ?? null,
    artStyle: input.artStyle ?? null,
    genre: input.genre ?? null,
    modelRef: input.modelRef ?? null,
    skillName: input.skillName,
    sectionKey: input.sectionKey ?? null,
    priority: input.priority,
    enabled: input.enabled,
  };
  db.insert(skillRoutes)
    .values({ ...row, updatedAt: now() })
    .onConflictDoUpdate({ target: skillRoutes.id, set: { ...row, updatedAt: now() } })
    .run();
  return { row };
}

/**
 * 删除 DB 行：内置 id → 重置为内置默认；自定义 id → 移除。
 * `reset: true` 表示删的是内置覆盖行（界面据此回到内置值）；id 既非内置也不存在时返回 `skill_route_not_found`。
 */
export function deleteSkillRoute(
  db: MarkArtLandDb,
  id: string,
): { reset: boolean } | SkillRouteConfigError {
  const existing = db.select().from(skillRoutes).where(eq(skillRoutes.id, id)).get();
  const builtin = BUILTIN_SKILL_ROUTES.some((row) => row.id === id);
  if (!existing && !builtin) {
    return { error: "skill_route_not_found", message: `Skill route not found: ${id}` };
  }
  if (existing) db.delete(skillRoutes).where(eq(skillRoutes.id, id)).run();
  return { reset: builtin };
}

/** id 是否是已知行：内置表里有，或 DB 里已存在。用于区分「覆盖」与「指向不存在的行」。 */
function isKnownRouteId(db: MarkArtLandDb, id: string): boolean {
  if (BUILTIN_SKILL_ROUTES.some((row) => row.id === id)) return true;
  return !!db.select({ id: skillRoutes.id }).from(skillRoutes).where(eq(skillRoutes.id, id)).get();
}

/**
 * 比较两个条件组的「同键」关系：逐维比较，空值互等，非空值按各自归一规则比较
 * （画风/题材归一大小写与分隔符，其余维度只 trim）。两侧都空视为相等。
 */
function sameConditions(
  a: Pick<SkillRouteRow, (typeof SKILL_ROUTE_DIMENSIONS)[number]>,
  b: Pick<SkillRouteUpsert, (typeof SKILL_ROUTE_DIMENSIONS)[number]>,
): boolean {
  return SKILL_ROUTE_DIMENSIONS.every((dimension) => {
    const left = a[dimension];
    const right = b[dimension];
    if (!left && !right) return true;
    if (!left || !right) return false;
    return normalizeRouteValue(dimension, left) === normalizeRouteValue(dimension, right);
  });
}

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

export type SkillRouteConfigErrorCode =
  | "skill_route_invalid_conditions"
  | "skill_route_skill_unknown"
  | "skill_route_conflict"
  | "skill_route_not_found";

export interface SkillRouteConfigError {
  error: SkillRouteConfigErrorCode;
  message: string;
}

export interface SkillRouteSummary {
  row: SkillRouteRow;
  builtin: boolean;
  overridden: boolean;
}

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
 * 保存（新建或按 id 覆盖，内置 id 覆盖 = shadow）。同键歧义消灭在配置期：
 * 同 slot + 同归一条件组 + 同优先级 + 均启用 → skill_route_conflict。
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

/** 删除 DB 行：内置 id → 重置为内置默认；自定义 id → 移除。 */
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

function isKnownRouteId(db: MarkArtLandDb, id: string): boolean {
  if (BUILTIN_SKILL_ROUTES.some((row) => row.id === id)) return true;
  return !!db.select({ id: skillRoutes.id }).from(skillRoutes).where(eq(skillRoutes.id, id)).get();
}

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

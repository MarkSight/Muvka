/**
 * 技能路由的解析入口：按 slot 声明的阶梯逐级 first-hit，命中即终点（fail-closed）。
 *
 * 数据通道：消费方（promptGeneration、creativeDocumentTasks、flowGuardConfig、productionSkillRunner 等）
 * → `resolveSkillRoute` → `skill_routes` 表 + `BUILTIN_SKILL_ROUTES` → 技能名与 sectionKey；
 * 决策记录同时追加 audit 的 `skill_route` 事件。
 * 不变量：同级多行按 priority 降序取第一；同级同优先级是配置歧义，运行期抛 `skill_route_ambiguous`
 * （保存期已拒绝，这里是旧数据/并发写入的兜底）；命中行指向的技能不存在或被禁用算错误，不向下层回退。
 * 未命中时：`required` 抛 `skill_route_miss`，否则返回 `null`。
 * 性能：生效行量级 < 100 且 better-sqlite3 同步读取，直查不缓存，配置变更即时生效。
 *
 * 设计：docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md
 *
 * 被 `diagnosticCodeRegistry.test.ts` 按源码文本扫描：`SkillRouteError("…")` 的四个码会经
 * `creativeDocumentTasks` 透传成 409 进界面，必须登记三语白话。
 */
import { type DbTransaction, type MarkArtLandDb, skillRoutes } from "@markartland/db";
import {
  SKILL_ROUTE_DIMENSIONS,
  type SkillRouteConditions,
  type SkillRouteDimension,
  type SkillRouteExplain,
  type SkillRouteRow,
  type SkillRouteSlot,
} from "@markartland/shared";
import { auditOwner } from "../audit/auditOwner";
import { BUILTIN_SKILL_ROUTES } from "./builtin";
import { SKILL_ROUTE_SLOT_DECLARATIONS, routeValuesEqual } from "./slots";

/** 解析失败的稳定错误码；对应 fail-closed 的三种命中后失败与未命中。 */
export type SkillRouteErrorCode =
  | "skill_route_miss"
  | "skill_route_ambiguous"
  | "skill_route_skill_unknown"
  | "skill_route_skill_disabled";

/** 解析失败时抛出的错误；`explain` 带完整决策记录，便于排障与审计。 */
export class SkillRouteError extends Error {
  /** 解析阶段的决策记录；构造时就带上下文，调用方可直接展示。 */
  constructor(
    readonly code: SkillRouteErrorCode,
    message: string,
    readonly explain?: SkillRouteExplain,
  ) {
    super(message);
    this.name = "SkillRouteError";
  }
}

/** 解析成功的结果：技能名、可选小节、命中的行 id 与决策记录。 */
export interface ResolvedSkillRoute {
  skillName: string;
  /** 技能内的分节键；`null` 表示用整份技能。 */
  sectionKey: string | null;
  routeRowId: string;
  explain: SkillRouteExplain;
}

/** 技能查找端口；由调用方传入（生产是 `skillSource()`），测试可替换。 */
interface SkillLookup {
  find(name: string): { name: string; enabled: boolean } | undefined;
}

/**
 * 生效行 = 内置行（代码）被 DB 同 id 行覆盖 + DB 自定义行追加。
 *
 * 量级 < 100 行且 better-sqlite3 同步读取，直查不缓存；配置变更即时生效。
 * DB 行直接按 `SkillRouteRow` 形状使用——字段合法性由写入侧（`config.saveSkillRoute` 与 API 的
 * zod schema）保证，这里不做运行期校验。返回顺序由 Map 插入序决定：内置行按声明顺序，同 id 覆盖
 * 不改变位置，DB 自定义行追加在后；顺序不影响匹配（同级内按 priority 与 id 排序）。
 */
export function effectiveSkillRoutes(db: MarkArtLandDb | DbTransaction): SkillRouteRow[] {
  const dbRows = db.select().from(skillRoutes).all() as SkillRouteRow[];
  const byId = new Map<string, SkillRouteRow>();
  for (const builtin of BUILTIN_SKILL_ROUTES) byId.set(builtin.id, builtin);
  for (const dbRow of dbRows) byId.set(dbRow.id, dbRow);
  return [...byId.values()];
}

/**
 * 决策管线单入口：逐级 first-hit（②查找配置化 + ③显式访问顺序）。
 *
 * - 同级多行按 priority 降序取第一；同级同优先级多行 = 配置歧义，fail-closed
 *   抛 skill_route_ambiguous（保存期已拒绝，这里是旧数据/并发写入的运行期兜底）。
 * - 命中即终点：命中行指向的技能不存在/被禁用是错误而不是「未命中再下探」，
 *   防止静默回退到更一般的行（P2 fail-closed 延伸）。
 * - 每次解析产出 explain 决策记录并追加 audit `skill_route` 事件（④可解释；
 *   旁路观察者异常自吞，绝不中断解析）。
 *
 * `required` 缺省取 slot 声明的值（`SKILL_ROUTE_SLOT_DECLARATIONS`）。返回 `null` 只表示
 * 「可选 slot 未命中」；其余失败（未命中且必需、歧义、技能不存在/被禁用）一律抛 {@link SkillRouteError}。
 */
export function resolveSkillRoute(
  db: MarkArtLandDb | DbTransaction,
  input: { slot: SkillRouteSlot; context: SkillRouteConditions; required?: boolean },
  skills: SkillLookup,
): ResolvedSkillRoute | null {
  const declaration = SKILL_ROUTE_SLOT_DECLARATIONS[input.slot];
  const required = input.required ?? declaration.required;
  const rows = effectiveSkillRoutes(db).filter(
    (candidate) => candidate.slot === input.slot && candidate.enabled,
  );

  const explain: SkillRouteExplain = {
    slot: input.slot,
    context: pickContext(input.context),
    ladder: [],
    chosen: null,
    decision: "miss",
  };

  for (const level of declaration.ladder) {
    if (!level.every((dimension) => hasValue(input.context[dimension]))) {
      explain.ladder.push({ level, outcome: "skipped", matchedRowId: null, candidates: 0 });
      continue;
    }
    const matches = rows.filter((row) => rowMatchesLevel(row, level, input.context));
    if (matches.length === 0) {
      explain.ladder.push({ level, outcome: "miss", matchedRowId: null, candidates: 0 });
      continue;
    }
    matches.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    const top = matches[0] as SkillRouteRow;
    const tied = matches.filter((row) => row.priority === top.priority);
    explain.ladder.push({
      level,
      outcome: "hit",
      matchedRowId: top.id,
      candidates: matches.length,
    });
    if (tied.length > 1) {
      trace(explain, "ambiguous");
      throw new SkillRouteError(
        "skill_route_ambiguous",
        `技能路由歧义：slot ${input.slot} 在同一层级命中 ${tied.length} 条同优先级行（${tied
          .map((row) => row.id)
          .join("、")}）。`,
        explain,
      );
    }

    const skill = skills.find(top.skillName);
    if (!skill) {
      trace(explain, "skill_unknown");
      throw new SkillRouteError(
        "skill_route_skill_unknown",
        `技能路由命中行 ${top.id} 指向的技能不存在：${top.skillName}。`,
        explain,
      );
    }
    if (!skill.enabled) {
      trace(explain, "skill_disabled");
      throw new SkillRouteError(
        "skill_route_skill_disabled",
        `技能路由命中行 ${top.id} 指向的技能已禁用：${top.skillName}。`,
        explain,
      );
    }

    explain.chosen = {
      rowId: top.id,
      skillName: top.skillName,
      sectionKey: top.sectionKey ?? null,
    };
    explain.decision = "use";
    trace(explain, "use");
    return {
      skillName: top.skillName,
      sectionKey: top.sectionKey ?? null,
      routeRowId: top.id,
      explain,
    };
  }

  trace(explain, required ? "miss_required" : "miss_optional");
  if (!required) return null;
  throw new SkillRouteError(
    "skill_route_miss",
    `技能路由未命中：slot ${input.slot}（条件 ${JSON.stringify(pickContext(input.context))}）没有可用配置行。`,
    explain,
  );
}

/**
 * 判断一行是否匹配某一级阶梯：该级维度必须全部与上下文归一相等，级外维度必须为空
 * （行上带了级外条件就不是这一层的候选）。
 */
function rowMatchesLevel(
  row: SkillRouteRow,
  level: readonly SkillRouteDimension[],
  context: SkillRouteConditions,
): boolean {
  for (const dimension of SKILL_ROUTE_DIMENSIONS) {
    const inLevel = level.includes(dimension);
    const rowValue = row[dimension];
    if (inLevel) {
      if (!routeValuesEqual(dimension, rowValue, context[dimension])) return false;
    } else if (hasValue(rowValue)) {
      return false;
    }
  }
  return true;
}

/** 是否有实际取值（非空字符串）；空白串按「没有」处理。 */
function hasValue(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 拍下本次匹配的上下文快照，只保留有值的维度（决策记录与日志用，避免空字段噪声）。 */
function pickContext(context: SkillRouteConditions): SkillRouteConditions {
  const out: SkillRouteConditions = {};
  for (const dimension of SKILL_ROUTE_DIMENSIONS) {
    if (hasValue(context[dimension])) out[dimension] = context[dimension];
  }
  return out;
}

/** ④决策可解释：console JSON（稳定前缀）+ audit 事件；观察者失败不影响主流程。 */
function trace(explain: SkillRouteExplain, decision: string): void {
  const payload = { ...explain, outcome: decision };
  try {
    console.info(`[skill-route] ${JSON.stringify(payload)}`);
  } catch {
    // 决策记录绝不中断技能解析。
  }
  try {
    auditOwner.event("skill_route", payload);
  } catch {
    // 同上。
  }
}

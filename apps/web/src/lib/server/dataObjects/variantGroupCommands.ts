/**
 * 交付变体组（`deliveryVariantGroups`、`deliveryVariantMembers`）的命令与查询口：
 * 建组、加成员、重做成员、对比读数与晋升胜出成员。
 *
 * 数据通道：`promoClipPipeline` 的 hook 换头实验与 `delivery` 页面 → 本模块 → 两张变体表；
 * 成员上的 `gateRunId` 指向 `deliveryGateRuns`，读对比时一并带上闸门状态与检查项。
 * 边界：本模块不做闸门判定（`deliveryGateEvaluator` 负责）也不重算指标；晋升只接受既有的闸门
 * 通过结论，不在这里重新评估。
 * 不变量：
 *   1. 基线不可替换、历史不改写：重做成员是「插一行新的 + 把旧行标成 `superseded`」，
 *      `supersedesMemberId` 串起替换链；
 *   2. 交付维度（画幅、语言）不能当实验轴 —— 那是交付要求，不是实验变量；
 *   3. 同一个候选在同一个组里只能出现过一行，包括已被替换的行。
 * 隔离：所有查询都带 `projectId`；闸门引用还要求落在同一个候选上。
 * 幂等：重复加同一个候选返回 `already_exists`，不做静默复用 —— 调用方需要能分辨。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：本文件是
 * 两张变体表的唯一 command/query owner，注释里不得出现调用形态的表写入。
 */

import {
  type MarkArtLandDb,
  deliveryGateResults,
  deliveryGateRuns,
  deliveryVariantGroups,
  deliveryVariantMembers,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { auditOwner } from "../audit/auditOwner";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** 不能当实验轴的交付维度；`aspect_ratio` / `language` 是同一概念的其他写法。 */
const DELIVERY_DIMENSIONS = new Set(["aspect", "aspect_ratio", "locale", "language"]);

/** 只用到读与两个写方法，方便在测试里注入受限的数据库口。 */
type VariantGroupDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;
type TransactionalVariantGroupDb = VariantGroupDb & {
  transaction<T>(callback: (tx: VariantGroupDb) => T): T;
};

export interface VariantMemberInput {
  id?: string;
  /** 候选类型（如 `video`）；与 `candidateId` 一起定位候选，也是该组内的成员判重键。 */
  candidateKind: string;
  candidateId: string;
  /** 该成员在实验轴上的取值；必须与基线不同。 */
  axisValue: string;
  /** 交付画幅；这里只记录成员自身的画幅，用于对比与提示。 */
  aspectRatio: string;
  /** 交付语言。 */
  locale: string;
  /** 从哪个成员派生而来；缺省 null。 */
  sourceMemberId?: string | null;
  batchId?: string | null;
  clipId?: string | null;
  taskId?: string | null;
  /** 该候选的交付闸门运行 id；给了就必须与候选匹配。 */
  gateRunId?: string | null;
  tags?: Record<string, unknown>;
  /** 实验产出的观测值；null 表示还没有结果。 */
  outcome?: Record<string, unknown> | null;
}

/** 建组入参；`baseline` 同时建组基线成员，必须是这个组的第一条成员。 */
export interface CreateVariantGroupInput {
  id?: string;
  /** 组业务键；同一项目内唯一。 */
  groupKey: string;
  targetKind: string;
  targetId: string;
  /** 实验轴名；不能是交付维度。 */
  axis: string;
  baseline: VariantMemberInput;
}

/** 晋升入参；人工决定的证据，会和胜出成员一起留在组上。 */
export interface PromoteVariantMemberInput {
  reviewer: string;
  reason: string;
}

/** 对比读模型：组 + 成员（附闸门状态、检查项与两个比较标记）。 */
export interface DeliveryVariantComparison {
  group: typeof deliveryVariantGroups.$inferSelect;
  members: Array<
    typeof deliveryVariantMembers.$inferSelect & {
      /** 成员闸门的总体状态；没关联闸门时为 null。 */
      gateStatus: string | null;
      /** 该闸门的逐项检查结果，按创建时间倒序。 */
      gateChecks: Array<typeof deliveryGateResults.$inferSelect>;
      /** 是不是组基线（由组上的 `baselineMemberId` 算出，不是行上的字段）。 */
      isBaseline: boolean;
      /** 是不是已晋升的胜出成员。 */
      isWinner: boolean;
    }
  >;
}

/** 归一化项目 id：空白串等于没有项目。 */
function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

/** 去空白；空串按「没给」处理（返回 null），调用方据此区分缺省与空白。 */
function required(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized || null;
}

/** 轴名是否属于交付维度；大小写与空白先归一，避免 `Aspect` 绕过检查。 */
function isDeliveryDimension(axis: string): boolean {
  return DELIVERY_DIMENSIONS.has(axis.trim().toLowerCase());
}

/** 变体写操作的审计出口：`state_write`，聚合固定为 `delivery_variant_groups`。 */
function traceWrite(context: OperationContext, action: string, groupId: string): void {
  auditOwner.event("state_write", {
    aggregate: "delivery_variant_groups",
    action,
    groupId,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
  });
}

/** 需要时才开事务：普通连接自己开一个，事务句柄直接复用（SQLite 不支持嵌套事务）。 */
function withTransaction<T>(db: VariantGroupDb, callback: (tx: VariantGroupDb) => T): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalVariantGroupDb).transaction(callback);
  }
  return callback(db);
}

/** 成员必填项：五个字段都要非空；返回第一条缺失说明，全有则 null。 */
function memberInputError(input: VariantMemberInput): string | null {
  if (!required(input.candidateKind)) return "candidateKind is required";
  if (!required(input.candidateId)) return "candidateId is required";
  if (!required(input.axisValue)) return "axisValue is required";
  if (!required(input.aspectRatio)) return "aspectRatio is required";
  if (!required(input.locale)) return "locale is required";
  return null;
}

/**
 * 组装成员行的插入值：字符串字段统一 trim，缺省 `id` 现铸、`status` 固定 `active`。
 * `baselineMemberId` 指组基线（基线行自己传 null）；`extra.supersedesMemberId` 只在重做路径传入。
 */
function memberValues(
  input: VariantMemberInput,
  projectId: string,
  groupId: string,
  baselineMemberId: string | null,
  timestamp: number,
  extra: { supersedesMemberId: string | null } = {
    supersedesMemberId: null,
  },
) {
  return {
    id: input.id ?? newId("dvm"),
    projectId,
    groupId,
    candidateKind: input.candidateKind.trim(),
    candidateId: input.candidateId.trim(),
    axisValue: input.axisValue.trim(),
    aspectRatio: input.aspectRatio.trim(),
    locale: input.locale.trim(),
    baselineMemberId,
    sourceMemberId: required(input.sourceMemberId),
    supersedesMemberId: extra.supersedesMemberId,
    batchId: required(input.batchId),
    clipId: required(input.clipId),
    taskId: required(input.taskId),
    gateRunId: required(input.gateRunId),
    tags: input.tags ?? {},
    outcome: input.outcome ?? null,
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies typeof deliveryVariantMembers.$inferInsert;
}

/** 按项目 + 组 id 取组；别的项目或已删除都返回 undefined。 */
function groupFor(
  db: VariantGroupDb,
  projectId: string,
  groupId: string,
): typeof deliveryVariantGroups.$inferSelect | undefined {
  return db
    .select()
    .from(deliveryVariantGroups)
    .where(
      and(eq(deliveryVariantGroups.projectId, projectId), eq(deliveryVariantGroups.id, groupId)),
    )
    .get();
}

/** 按项目 + 组 + 成员 id 取成员；组 id 也参与条件，防止跨组取行。 */
function memberFor(
  db: VariantGroupDb,
  projectId: string,
  groupId: string,
  memberId: string,
): typeof deliveryVariantMembers.$inferSelect | undefined {
  return db
    .select()
    .from(deliveryVariantMembers)
    .where(
      and(
        eq(deliveryVariantMembers.projectId, projectId),
        eq(deliveryVariantMembers.groupId, groupId),
        eq(deliveryVariantMembers.id, memberId),
      ),
    )
    .get();
}

/**
 * 成员上的闸门引用是否合法：没给就通过；给了则闸门必须存在、属于本项目，且
 * `candidateKind` / `candidateId` 与成员指向同一个候选 —— 否则会出现「A 的闸门结论给 B 用」。
 */
function validGateReference(
  db: VariantGroupDb,
  projectId: string,
  input: VariantMemberInput,
): boolean {
  const gateRunId = required(input.gateRunId);
  if (!gateRunId) return true;
  return Boolean(
    db
      .select({ id: deliveryGateRuns.id })
      .from(deliveryGateRuns)
      .where(
        and(
          eq(deliveryGateRuns.projectId, projectId),
          eq(deliveryGateRuns.id, gateRunId),
          eq(deliveryGateRuns.candidateKind, input.candidateKind.trim()),
          eq(deliveryGateRuns.candidateId, input.candidateId.trim()),
        ),
      )
      .get(),
  );
}

/**
 * 给一个单轴实验建组和它的持久基线成员。
 *
 * 幂等键是 `(projectId, groupKey)`：已存在返回 `already_exists`，不静默复用。`groupKey`、
 * `targetKind`、`targetId`、`axis` 与基线成员的五个必填字段都要非空；`axis` 不能是交付维度
 * （画幅、语言由交付要求决定，不是实验变量）。
 * 副作用：组与基线在同一个事务里写入，组的 `baselineMemberId` 直接指向新基线；成功后记
 * `state_write` 审计。
 */
export function createVariantGroup(
  db: VariantGroupDb,
  context: OperationContext,
  input: CreateVariantGroupInput,
): DomainResult<{
  group: typeof deliveryVariantGroups.$inferSelect;
  baseline: typeof deliveryVariantMembers.$inferSelect;
}> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const groupKey = required(input.groupKey);
  const targetKind = required(input.targetKind);
  const targetId = required(input.targetId);
  const axis = required(input.axis);
  if (!groupKey || !targetKind || !targetId || !axis)
    return domainFailure("invalid_input", "groupKey, targetKind, targetId, and axis are required");
  if (isDeliveryDimension(axis))
    return domainFailure(
      "invalid_input",
      "aspect and locale are delivery dimensions, not experiment axes",
    );
  const baselineError = memberInputError(input.baseline);
  if (baselineError) return domainFailure("invalid_input", baselineError);
  if (!validGateReference(db, projectId, input.baseline))
    return domainFailure(
      "invalid_relation",
      "Delivery gate does not belong to the baseline candidate",
    );

  const existing = db
    .select({ id: deliveryVariantGroups.id })
    .from(deliveryVariantGroups)
    .where(
      and(
        eq(deliveryVariantGroups.projectId, projectId),
        eq(deliveryVariantGroups.groupKey, groupKey),
      ),
    )
    .get();
  if (existing) return domainFailure("already_exists", "Variant group key already exists");

  const groupId = input.id ?? newId("dvg");
  const timestamp = now();
  const baseline = memberValues(input.baseline, projectId, groupId, null, timestamp);
  const group = {
    id: groupId,
    projectId,
    groupKey,
    targetKind,
    targetId,
    axis,
    baselineMemberId: baseline.id,
    winnerMemberId: null,
    winnerReviewer: null,
    winnerReason: null,
    winnerAt: null,
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies typeof deliveryVariantGroups.$inferInsert;

  withTransaction(db, (tx) => {
    tx.insert(deliveryVariantGroups).values(group).run();
    tx.insert(deliveryVariantMembers).values(baseline).run();
  });
  traceWrite(context, "create", groupId);
  return domainSuccess({ group, baseline });
}

/**
 * 加一个只在实验轴上与基线不同的成员。
 *
 * 前置：组存在且 `status = "active"`（已晋升的组不再收新成员）；基线必须还在；成员轴值不能与
 * 基线相同；闸门引用（若给）要与候选匹配。
 * 幂等：`(candidateKind, candidateId)` 在这个组里出现过（含已被替换的行）就返回
 * `already_exists`。
 * 副作用：同一个事务里插成员行并把组的 `updatedAt` 推到当前时间。
 */
export function addVariantMember(
  db: VariantGroupDb,
  context: OperationContext,
  groupId: string,
  input: VariantMemberInput,
): DomainResult<typeof deliveryVariantMembers.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const normalizedGroupId = required(groupId);
  if (!normalizedGroupId) return domainFailure("invalid_input", "groupId is required");
  const inputError = memberInputError(input);
  if (inputError) return domainFailure("invalid_input", inputError);
  const group = groupFor(db, projectId, normalizedGroupId);
  if (!group || !group.baselineMemberId)
    return domainFailure("not_found", "Variant group not found");
  if (group.status !== "active")
    return domainFailure("invalid_transition", "Variant group is not active");

  const baseline = memberFor(db, projectId, normalizedGroupId, group.baselineMemberId);
  if (!baseline) return domainFailure("operation_failed", "Variant group baseline is missing");
  if (baseline.axisValue === input.axisValue.trim())
    return domainFailure(
      "invalid_input",
      "Variant member must differ from the baseline on the group axis",
    );
  if (!validGateReference(db, projectId, input))
    return domainFailure("invalid_relation", "Delivery gate does not belong to this candidate");

  const exists = db
    .select({ id: deliveryVariantMembers.id })
    .from(deliveryVariantMembers)
    .where(
      and(
        eq(deliveryVariantMembers.groupId, normalizedGroupId),
        eq(deliveryVariantMembers.candidateKind, input.candidateKind.trim()),
        eq(deliveryVariantMembers.candidateId, input.candidateId.trim()),
      ),
    )
    .get();
  if (exists) return domainFailure("already_exists", "Candidate is already a member of this group");

  const timestamp = now();
  const member = memberValues(input, projectId, normalizedGroupId, baseline.id, timestamp);
  withTransaction(db, (tx) => {
    tx.insert(deliveryVariantMembers).values(member).run();
    tx.update(deliveryVariantGroups)
      .set({ updatedAt: timestamp })
      .where(eq(deliveryVariantGroups.id, normalizedGroupId))
      .run();
  });
  traceWrite(context, "add_member", normalizedGroupId);
  return domainSuccess(member);
}

/**
 * 重做一个非基线成员，同时保留组的原基线与其他成员。
 *
 * 不可改写历史：新行带 `supersedesMemberId = 旧行 id`，旧行只在同一事务里被标成 `superseded`，
 * 不删行也不原地改内容。基线永远不能被替换（`invalid_transition`），只有 `active` 成员能重做。
 * 前置同 {@link addVariantMember}：新候选还没在这个组里出现过，轴值与基线不同，闸门引用匹配。
 */
export function regenerateVariantMember(
  db: VariantGroupDb,
  context: OperationContext,
  groupId: string,
  memberId: string,
  input: VariantMemberInput,
): DomainResult<typeof deliveryVariantMembers.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const normalizedGroupId = required(groupId);
  const normalizedMemberId = required(memberId);
  if (!normalizedGroupId || !normalizedMemberId)
    return domainFailure("invalid_input", "groupId and memberId are required");
  const inputError = memberInputError(input);
  if (inputError) return domainFailure("invalid_input", inputError);
  const group = groupFor(db, projectId, normalizedGroupId);
  if (!group || !group.baselineMemberId)
    return domainFailure("not_found", "Variant group not found");
  if (group.status !== "active")
    return domainFailure("invalid_transition", "Variant group is not active");
  if (group.baselineMemberId === normalizedMemberId)
    return domainFailure("invalid_transition", "Baseline members cannot be superseded");
  const current = memberFor(db, projectId, normalizedGroupId, normalizedMemberId);
  if (!current) return domainFailure("not_found", "Variant member not found");
  if (current.status !== "active")
    return domainFailure("invalid_transition", "Only active members can be regenerated");

  const baseline = memberFor(db, projectId, normalizedGroupId, group.baselineMemberId);
  if (!baseline) return domainFailure("operation_failed", "Variant group baseline is missing");
  if (baseline.axisValue === input.axisValue.trim())
    return domainFailure(
      "invalid_input",
      "Regenerated member must differ from the baseline on the group axis",
    );
  if (!validGateReference(db, projectId, input))
    return domainFailure("invalid_relation", "Delivery gate does not belong to this candidate");

  const candidate = db
    .select({ id: deliveryVariantMembers.id })
    .from(deliveryVariantMembers)
    .where(
      and(
        eq(deliveryVariantMembers.groupId, normalizedGroupId),
        eq(deliveryVariantMembers.candidateKind, input.candidateKind.trim()),
        eq(deliveryVariantMembers.candidateId, input.candidateId.trim()),
      ),
    )
    .get();
  if (candidate)
    return domainFailure("already_exists", "Candidate is already a member of this group");

  const timestamp = now();
  const member = memberValues(input, projectId, normalizedGroupId, baseline.id, timestamp, {
    supersedesMemberId: current.id,
  });
  withTransaction(db, (tx) => {
    tx.insert(deliveryVariantMembers).values(member).run();
    tx.update(deliveryVariantMembers)
      .set({ status: "superseded", updatedAt: timestamp })
      .where(eq(deliveryVariantMembers.id, current.id))
      .run();
    tx.update(deliveryVariantGroups)
      .set({ updatedAt: timestamp })
      .where(eq(deliveryVariantGroups.id, normalizedGroupId))
      .run();
  });
  traceWrite(context, "regenerate_member", normalizedGroupId);
  return domainSuccess(member);
}

/**
 * 并排对比读数：不做排名 —— 结果不完整的成员不该被算出一个名次。
 *
 * 成员按创建时间倒序；闸门与检查项各用一次批量查询取回，不按成员逐条查。
 * `isBaseline` / `isWinner` 由组上的指针现算，不依赖成员行字段。
 */
export function readVariantComparison(
  db: VariantGroupDb,
  context: OperationContext,
  groupId: string,
): DomainResult<DeliveryVariantComparison> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const normalizedGroupId = required(groupId);
  if (!normalizedGroupId) return domainFailure("invalid_input", "groupId is required");
  const group = groupFor(db, projectId, normalizedGroupId);
  if (!group) return domainFailure("not_found", "Variant group not found");
  const members = db
    .select()
    .from(deliveryVariantMembers)
    .where(
      and(
        eq(deliveryVariantMembers.projectId, projectId),
        eq(deliveryVariantMembers.groupId, normalizedGroupId),
      ),
    )
    .orderBy(desc(deliveryVariantMembers.createdAt))
    .all();
  const gateIds = [
    ...new Set(members.flatMap((member) => (member.gateRunId ? [member.gateRunId] : []))),
  ];
  const gates =
    gateIds.length === 0
      ? []
      : db
          .select({ id: deliveryGateRuns.id, status: deliveryGateRuns.status })
          .from(deliveryGateRuns)
          .where(
            and(eq(deliveryGateRuns.projectId, projectId), inArray(deliveryGateRuns.id, gateIds)),
          )
          .all();
  const gateStatusById = new Map(gates.map((gate) => [gate.id, gate.status]));
  const gateChecks =
    gateIds.length === 0
      ? []
      : db
          .select()
          .from(deliveryGateResults)
          .where(
            and(
              eq(deliveryGateResults.projectId, projectId),
              inArray(deliveryGateResults.gateRunId, gateIds),
            ),
          )
          .orderBy(desc(deliveryGateResults.createdAt))
          .all();
  const gateChecksById = new Map<string, Array<typeof deliveryGateResults.$inferSelect>>();
  for (const gateCheck of gateChecks) {
    const checks = gateChecksById.get(gateCheck.gateRunId) ?? [];
    checks.push(gateCheck);
    gateChecksById.set(gateCheck.gateRunId, checks);
  }
  return domainSuccess({
    group,
    members: members.map((member) => ({
      ...member,
      gateStatus: member.gateRunId ? (gateStatusById.get(member.gateRunId) ?? null) : null,
      gateChecks: member.gateRunId ? (gateChecksById.get(member.gateRunId) ?? []) : [],
      isBaseline: member.id === group.baselineMemberId,
      isWinner: member.id === group.winnerMemberId,
    })),
  });
}

/** 列一个项目的组，按 `updatedAt` 倒序、id 兜底；成员明细交给 {@link readVariantComparison}。 */
export function listDeliveryVariantGroups(
  db: VariantGroupDb,
  context: OperationContext,
): DomainResult<Array<typeof deliveryVariantGroups.$inferSelect>> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess(
    db
      .select()
      .from(deliveryVariantGroups)
      .where(eq(deliveryVariantGroups.projectId, projectId))
      .orderBy(desc(deliveryVariantGroups.updatedAt), desc(deliveryVariantGroups.id))
      .all(),
  );
}

/**
 * 把一个明确通过闸门的活跃成员晋升为胜出成员，并留下人工决定的证据。
 *
 * 守卫：成员必须是 `active` 且带 `gateRunId`；闸门要属于同一候选并且 `status = "pass"`
 * —— 只凭成员行上的引用不够，这里重新按候选核对一次。
 * 副作用：一次写入设置组的 `winner*` 字段并把组置成 `promoted`，之后
 * {@link addVariantMember} 与 {@link regenerateVariantMember} 都会因组不再是 `active` 而拒绝；
 * 成功后记 `state_write` 审计。重复晋升同一个成员也算一次新的写入（会覆盖人工理由），
 * 不做幂等短路。
 */
export function promoteVariantMember(
  db: VariantGroupDb,
  context: OperationContext,
  groupId: string,
  memberId: string,
  input: PromoteVariantMemberInput,
): DomainResult<typeof deliveryVariantGroups.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const normalizedGroupId = required(groupId);
  const normalizedMemberId = required(memberId);
  const reviewer = required(input.reviewer);
  const reason = required(input.reason);
  if (!normalizedGroupId || !normalizedMemberId || !reviewer || !reason)
    return domainFailure("invalid_input", "groupId, memberId, reviewer, and reason are required");
  const group = groupFor(db, projectId, normalizedGroupId);
  if (!group) return domainFailure("not_found", "Variant group not found");
  const member = memberFor(db, projectId, normalizedGroupId, normalizedMemberId);
  if (!member) return domainFailure("not_found", "Variant member not found");
  if (member.status !== "active")
    return domainFailure("invalid_transition", "Only active members can be promoted");
  if (!member.gateRunId)
    return domainFailure(
      "invalid_transition",
      "A passing delivery gate is required before promotion",
    );
  const gate = db
    .select({ status: deliveryGateRuns.status })
    .from(deliveryGateRuns)
    .where(
      and(
        eq(deliveryGateRuns.projectId, projectId),
        eq(deliveryGateRuns.id, member.gateRunId),
        eq(deliveryGateRuns.candidateKind, member.candidateKind),
        eq(deliveryGateRuns.candidateId, member.candidateId),
      ),
    )
    .get();
  if (gate?.status !== "pass")
    return domainFailure("invalid_transition", "Only a delivery gate pass can be promoted");

  const timestamp = now();
  db.update(deliveryVariantGroups)
    .set({
      winnerMemberId: member.id,
      winnerReviewer: reviewer,
      winnerReason: reason,
      winnerAt: timestamp,
      status: "promoted",
      updatedAt: timestamp,
    })
    .where(
      and(eq(deliveryVariantGroups.projectId, projectId), eq(deliveryVariantGroups.id, group.id)),
    )
    .run();
  const updated = groupFor(db, projectId, group.id);
  if (!updated)
    return domainFailure("operation_failed", "Variant group disappeared after promotion");
  traceWrite(context, "promote_member", group.id);
  return domainSuccess(updated);
}

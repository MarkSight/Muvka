/**
 * 智能体决策候选与已确认决策的命令入口：候选的落库、编辑、驳回、确认，以及已确认决策的读取与删除。
 *
 * 数据通道：`agentDecisionExtraction` 从会话里抽决策 → 本模块写 `agentDecisionCandidates`；
 * 用户确认后写入 `creativeMemory`（`kind = "decision"`），由 `agentRecallContext` 召回。
 * 边界：路由层负责登录态与项目成员校验，本模块只按 `context.projectId` 收窄查询范围。
 * 需要人身份的写操作额外要求 `context.actor === "user"` 且 `actorId` 非空；
 * 智能体不能确认、编辑、驳回或删除决策。
 * 不变量：
 *   1. 候选按「项目 + 会话 + 轮次 + 指纹」去重，同指纹只能对应一份内容；
 *   2. 候选状态只允许 `provisional → confirmed | rejected`，终态不可再编辑；
 *   3. 已确认决策按 `decisionKey` 判重，同 key 冲突必须由调用方显式选择并存才能继续。
 * 副作用：成功的写操作记 `auditOwner` 事件并附 `projectChange`，由调用方提交后广播。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是 `agentDecisionCandidates` 的命令与查询 owner，注释里不得出现调用形态的表写入。
 */
import {
  type DbTransaction,
  type MuvkaDb,
  agentDecisionCandidates,
  agentSessions,
  creativeMemory,
} from "@muvka/db";
import { newId, now, projectChange } from "@muvka/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { auditOwner } from "../audit/auditOwner";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import { createCreativeMemory, deleteCreativeMemory } from "./narrativeCommands";

/** `agentDecisionCandidates` 的一行：从智能体会话里抽出的待人工处理的决策。 */
export type DecisionCandidate = typeof agentDecisionCandidates.$inferSelect;
/** 已确认决策在 `creativeMemory` 里的行（`kind = "decision"`），与小说记忆共用一张表。 */
export type ConfirmedDecision = typeof creativeMemory.$inferSelect;
/** 候选状态：`provisional` 待处理，`confirmed` 已确认为记忆，`rejected` 已驳回。 */
export type DecisionCandidateStatus = "provisional" | "confirmed" | "rejected";

/** 抽取器提交候选的输入；四个字符串字段都不允许空白。 */
export interface CreateDecisionCandidateInput {
  sessionId: string;
  turnId: string;
  fingerprint: string;
  /** 业务判重键；确认时同 key 的已有决策视为冲突。 */
  decisionKey: string;
  /** 可空；存库前 trim，未给或空串按空标题存。 */
  title?: string;
  content: string;
}

/** 编辑候选的补丁；字段缺省表示不改，改到的字段按创建时的规则校验。 */
export interface EditDecisionCandidateInput {
  decisionKey?: string;
  title?: string;
  content?: string;
}

/** 确认候选为正式决策的输入。 */
export interface ConfirmDecisionCandidateInput {
  /** 当前登录用户 id。只有 `OperationContext.actor` 不算身份，必须由调用方传入。 */
  actorId: string;
  /** 只有调用方已把返回的冲突详情展示给用户、用户选择并存之后才传 `keep_both`。 */
  conflictResolution?: "keep_both";
}

/** 同 key 冲突的详情：让前端看到「已有的有哪些、本次要写什么」。 */
export interface DecisionConflict {
  decisionKey: string;
  /** 该项目下同 key 的已确认决策，按确认时间与创建时间倒序。 */
  existing: Array<
    Pick<
      ConfirmedDecision,
      | "id"
      | "title"
      | "content"
      | "sourceSessionId"
      | "sourceTurnId"
      | "confirmedAt"
      | "confirmedBy"
    >
  >;
  candidate: Pick<
    DecisionCandidate,
    "id" | "title" | "content" | "sessionId" | "turnId" | "fingerprint"
  >;
  /** 允许的处理方式；命令层只接受 `keep_both`，`merge` 指调用方先让用户改候选再确认。 */
  actions: readonly ["merge", "keep_both"];
}

/** 确认成功的结果：候选已翻到 `confirmed`，`decision` 是新建（或复用）的记忆行。 */
export interface ConfirmDecisionResult {
  candidate: DecisionCandidate;
  decision: ConfirmedDecision;
}

/** 取 `context.projectId`，空白按未提供处理；返回 null 表示缺少项目范围。 */
function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

/** 校验必填文本：trim 后非空才通过，否则 `invalid_input`。 */
function requiredText(value: string, field: string): DomainResult<string> {
  const normalized = value.trim();
  return normalized
    ? domainSuccess(normalized)
    : domainFailure("invalid_input", `${field} must not be blank`);
}

/** 校验人工身份：`context.actor` 必须是 `user` 且 `actorId` 非空，确认/编辑/驳回/删除共用。 */
function requireHuman(context: OperationContext, actorId: string): DomainResult<string> {
  if (context.actor !== "user") {
    return domainFailure(
      "invalid_transition",
      "Decision confirmation, editing, rejection and deletion require a human user",
    );
  }
  return requiredText(actorId, "actorId");
}

/** 按项目 + id 读候选；查不到返回 `undefined`，调用方据此回 `not_found`（不区分不存在与不属于本项目）。 */
function ownedCandidate(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  candidateId: string,
): DecisionCandidate | undefined {
  return db
    .select()
    .from(agentDecisionCandidates)
    .where(
      and(
        eq(agentDecisionCandidates.projectId, projectId),
        eq(agentDecisionCandidates.id, candidateId),
      ),
    )
    .get();
}

/** 按项目 + id 读已确认决策；只认 `kind = "decision"` 的记忆行。 */
function ownedDecision(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  decisionId: string,
): ConfirmedDecision | undefined {
  return db
    .select()
    .from(creativeMemory)
    .where(
      and(
        eq(creativeMemory.projectId, projectId),
        eq(creativeMemory.id, decisionId),
        eq(creativeMemory.kind, "decision"),
      ),
    )
    .get();
}

/** 列出项目内同 `decisionKey` 的已确认决策，新的在前，用于冲突判定与展示。 */
function decisionConflicts(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  decisionKey: string,
): ConfirmedDecision[] {
  return db
    .select()
    .from(creativeMemory)
    .where(
      and(
        eq(creativeMemory.projectId, projectId),
        eq(creativeMemory.kind, "decision"),
        eq(creativeMemory.decisionKey, decisionKey),
      ),
    )
    .orderBy(desc(creativeMemory.confirmedAt), desc(creativeMemory.createdAt))
    .all();
}

/** 把冲突行裁剪成要展示给用户与回传前端的字段子集。 */
function conflictDetails(
  candidate: DecisionCandidate,
  existing: ConfirmedDecision[],
): DecisionConflict {
  return {
    decisionKey: candidate.decisionKey,
    existing: existing.map((row) => ({
      id: row.id,
      title: row.title,
      content: row.content,
      sourceSessionId: row.sourceSessionId,
      sourceTurnId: row.sourceTurnId,
      confirmedAt: row.confirmedAt,
      confirmedBy: row.confirmedBy,
    })),
    candidate: {
      id: candidate.id,
      title: candidate.title,
      content: candidate.content,
      sessionId: candidate.sessionId,
      turnId: candidate.turnId,
      fingerprint: candidate.fingerprint,
    },
    actions: ["merge", "keep_both"],
  };
}

/** 记一条 `state_write` 审计事件；带上传入的 actor/source/operationId，只在写成功后调用。 */
function traceWrite(
  context: OperationContext,
  action: string,
  objectId: string,
  state: string,
): void {
  auditOwner.event("state_write", {
    aggregate: "agent_decision_candidates",
    action,
    objectId,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
    state,
  });
}

/**
 * 落一条决策候选。
 *
 * 幂等键是「项目 + 会话 + 轮次 + 指纹」：同键同内容直接复用已有行（`reused: true`，不记审计、不发变更），
 * 同键不同内容返回 `already_exists` 并附候选 id 与两边内容。
 * 会话必须是本项目的 `agentSessions` 行，否则 `invalid_relation`（防止跨项目引用会话）。
 */
export function createDecisionCandidate(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  input: CreateDecisionCandidateInput,
): DomainResult<DecisionCandidate> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const sessionId = requiredText(input.sessionId, "sessionId");
  const turnId = requiredText(input.turnId, "turnId");
  const fingerprint = requiredText(input.fingerprint, "fingerprint");
  const decisionKey = requiredText(input.decisionKey, "decisionKey");
  const content = requiredText(input.content, "content");
  if (!sessionId.ok) return sessionId;
  if (!turnId.ok) return turnId;
  if (!fingerprint.ok) return fingerprint;
  if (!decisionKey.ok) return decisionKey;
  if (!content.ok) return content;

  const session = db
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(and(eq(agentSessions.id, sessionId.value), eq(agentSessions.projectId, projectId)))
    .get();
  if (!session) {
    return domainFailure(
      "invalid_relation",
      "Session does not belong to the operation project or is no longer available",
    );
  }

  const idempotency = and(
    eq(agentDecisionCandidates.projectId, projectId),
    eq(agentDecisionCandidates.sessionId, sessionId.value),
    eq(agentDecisionCandidates.turnId, turnId.value),
    eq(agentDecisionCandidates.fingerprint, fingerprint.value),
  );
  const existing = db.select().from(agentDecisionCandidates).where(idempotency).get();
  const normalizedTitle = input.title?.trim() ?? "";
  if (existing) {
    if (
      existing.decisionKey !== decisionKey.value ||
      existing.title !== normalizedTitle ||
      existing.content !== content.value
    ) {
      return domainFailure(
        "already_exists",
        "Candidate fingerprint already identifies different decision content",
        {
          details: {
            candidateId: existing.id,
            fingerprint: existing.fingerprint,
            existing: {
              decisionKey: existing.decisionKey,
              title: existing.title,
              content: existing.content,
            },
            proposed: {
              decisionKey: decisionKey.value,
              title: normalizedTitle,
              content: content.value,
            },
          },
        },
      );
    }
    return domainSuccess(existing, [], { reused: true });
  }

  const timestamp = now();
  const row: typeof agentDecisionCandidates.$inferInsert = {
    id: newId("decision_candidate"),
    projectId,
    sessionId: sessionId.value,
    turnId: turnId.value,
    fingerprint: fingerprint.value,
    decisionKey: decisionKey.value,
    title: normalizedTitle,
    content: content.value,
    status: "provisional",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(agentDecisionCandidates).values(row).onConflictDoNothing().run();
  // 插入可能被并发的同键写入抢先（`onConflictDoNothing` 静默跳过），所以按幂等键重读一次，
  // 拿到的可能是别人的行：内容一致就当复用，内容不同就报冲突。
  const stored = db.select().from(agentDecisionCandidates).where(idempotency).get();
  if (!stored) return domainFailure("operation_failed", "Decision candidate was not persisted");
  const reused = stored.id !== row.id;
  if (
    reused &&
    (stored.decisionKey !== row.decisionKey ||
      stored.title !== row.title ||
      stored.content !== row.content)
  ) {
    return domainFailure(
      "already_exists",
      "Candidate fingerprint was concurrently assigned to different decision content",
      { details: { candidateId: stored.id, fingerprint: stored.fingerprint } },
    );
  }
  if (!reused) traceWrite(context, "create_candidate", stored.id, stored.status);
  // 复用既有行属于幂等重放：不记审计也不再发变更，避免调用方重复广播。
  return domainSuccess(
    stored,
    reused ? [] : [projectChange("agent_history", { projectId, objectId: stored.id })],
    { reused },
  );
}

/** 按项目列出候选，可按状态与会话过滤；`limit` 夹在 1～500，按更新时间倒序。 */
export function listDecisionCandidates(
  db: MuvkaDb,
  context: OperationContext,
  options: { statuses?: DecisionCandidateStatus[]; sessionId?: string; limit?: number } = {},
): DomainResult<DecisionCandidate[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const filters = [eq(agentDecisionCandidates.projectId, projectId)];
  if (options.sessionId) filters.push(eq(agentDecisionCandidates.sessionId, options.sessionId));
  if (options.statuses?.length) {
    filters.push(inArray(agentDecisionCandidates.status, [...new Set(options.statuses)]));
  }
  const rows = db
    .select()
    .from(agentDecisionCandidates)
    .where(and(...filters))
    .orderBy(desc(agentDecisionCandidates.updatedAt), desc(agentDecisionCandidates.createdAt))
    .limit(limit)
    .all();
  return domainSuccess(rows);
}

/** 取单条候选；不存在或不属于本项目都返回 `not_found`。 */
export function getDecisionCandidate(
  db: MuvkaDb,
  context: OperationContext,
  candidateId: string,
): DomainResult<DecisionCandidate> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const candidate = ownedCandidate(db, projectId, candidateId);
  return candidate
    ? domainSuccess(candidate)
    : domainFailure("not_found", "Decision candidate not found");
}

/**
 * 编辑 `provisional` 候选；已确认或已驳回的候选返回 `invalid_transition`。
 *
 * 更新带 id 与状态条件，改不到行说明状态在读取后被改动，返回 `version_conflict`；
 * 空补丁只刷新 `updatedAt`。
 */
export function editDecisionCandidate(
  db: MuvkaDb,
  context: OperationContext,
  candidateId: string,
  actorId: string,
  patch: EditDecisionCandidateInput,
): DomainResult<DecisionCandidate> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, actorId);
  if (!human.ok) return human;
  const current = ownedCandidate(db, projectId, candidateId);
  if (!current) return domainFailure("not_found", "Decision candidate not found");
  if (current.status !== "provisional") {
    return domainFailure(
      "invalid_transition",
      "Only provisional decision candidates can be edited",
    );
  }
  const values: Partial<typeof agentDecisionCandidates.$inferInsert> = { updatedAt: now() };
  if (patch.decisionKey !== undefined) {
    const decisionKey = requiredText(patch.decisionKey, "decisionKey");
    if (!decisionKey.ok) return decisionKey;
    values.decisionKey = decisionKey.value;
  }
  if (patch.title !== undefined) values.title = patch.title.trim();
  if (patch.content !== undefined) {
    const content = requiredText(patch.content, "content");
    if (!content.ok) return content;
    values.content = content.value;
  }
  db.update(agentDecisionCandidates)
    .set(values)
    .where(
      and(
        eq(agentDecisionCandidates.projectId, projectId),
        eq(agentDecisionCandidates.id, candidateId),
        eq(agentDecisionCandidates.status, "provisional"),
      ),
    )
    .run();
  const updated = ownedCandidate(db, projectId, candidateId);
  if (!updated || updated.status !== "provisional") {
    return domainFailure(
      "version_conflict",
      "Decision candidate changed before the edit completed",
    );
  }
  traceWrite(context, "edit_candidate", candidateId, updated.status);
  return domainSuccess(updated, [
    projectChange("agent_history", { projectId, objectId: candidateId }),
  ]);
}

/**
 * 驳回 `provisional` 候选；已驳回时按幂等成功返回（`reused: true`），已确认的候选不允许驳回。
 *
 * 状态更新用 compare-and-set：影响行数不是 1 就说明有人抢先改了状态，返回 `version_conflict`。
 */
export function rejectDecisionCandidate(
  db: MuvkaDb,
  context: OperationContext,
  candidateId: string,
  actorId: string,
): DomainResult<DecisionCandidate> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, actorId);
  if (!human.ok) return human;
  const current = ownedCandidate(db, projectId, candidateId);
  if (!current) return domainFailure("not_found", "Decision candidate not found");
  if (current.status === "rejected") return domainSuccess(current, [], { reused: true });
  if (current.status !== "provisional") {
    return domainFailure("invalid_transition", "A confirmed decision candidate cannot be rejected");
  }
  const timestamp = now();
  const result = db
    .update(agentDecisionCandidates)
    .set({
      status: "rejected",
      rejectedAt: timestamp,
      rejectedBy: human.value,
      updatedAt: timestamp,
    })
    .where(
      and(
        eq(agentDecisionCandidates.projectId, projectId),
        eq(agentDecisionCandidates.id, candidateId),
        eq(agentDecisionCandidates.status, "provisional"),
      ),
    )
    .run();
  if (result.changes !== 1) {
    return domainFailure(
      "version_conflict",
      "Decision candidate changed before rejection completed",
    );
  }
  const rejected = ownedCandidate(db, projectId, candidateId);
  if (!rejected) return domainFailure("operation_failed", "Rejected candidate is unavailable");
  traceWrite(context, "reject_candidate", candidateId, rejected.status);
  return domainSuccess(rejected, [
    projectChange("agent_history", { projectId, objectId: candidateId }),
  ]);
}

/**
 * 把候选确认为正式决策：新建 `creativeMemory` 记忆行并把候选翻到 `confirmed`，两步在同一事务内完成。
 *
 * 冲突语义：项目内同 `decisionKey` 已有已确认决策时返回 `version_conflict`，`details` 是 `DecisionConflict`；
 * 只有调用方传 `conflictResolution: "keep_both"` 才继续写入。已确认的候选直接返回原结果（`reused: true`）；
 * 候选引用不到记忆行时返回 `invalid_relation`，表示记忆行已被删除或不再属于本项目。
 * 事务内会重读候选与冲突列表，防止「读快照 → 别人抢先确认」；事务里抛出的异常（CAS 失败、回读不到行）
 * 统一转成 `operation_failed` 且 `retryable: true`，是否重试由调用方决定。
 */
export function confirmDecisionCandidate(
  db: MuvkaDb,
  context: OperationContext,
  candidateId: string,
  input: ConfirmDecisionCandidateInput,
): DomainResult<ConfirmDecisionResult> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, input.actorId);
  if (!human.ok) return human;
  const candidate = ownedCandidate(db, projectId, candidateId);
  if (!candidate) return domainFailure("not_found", "Decision candidate not found");
  if (candidate.status === "rejected") {
    return domainFailure("invalid_transition", "A rejected decision candidate cannot be confirmed");
  }
  if (candidate.status === "confirmed") {
    const decision = candidate.confirmedMemoryId
      ? ownedDecision(db, projectId, candidate.confirmedMemoryId)
      : undefined;
    return decision
      ? domainSuccess({ candidate, decision }, [], { reused: true })
      : domainFailure(
          "invalid_relation",
          "The confirmed decision was deleted or no longer belongs to this project",
        );
  }

  const conflicts = decisionConflicts(db, projectId, candidate.decisionKey);
  if (conflicts.length > 0 && input.conflictResolution !== "keep_both") {
    return domainFailure(
      "version_conflict",
      "A confirmed decision already uses this decision key",
      {
        details: conflictDetails(candidate, conflicts),
      },
    );
  }

  let result: DomainResult<ConfirmDecisionResult>;
  try {
    result = db.transaction((tx) => {
      const transactionalDb = tx;
      const current = ownedCandidate(transactionalDb, projectId, candidateId);
      if (!current) return domainFailure("not_found", "Decision candidate not found");
      if (current.status !== "provisional") {
        return domainFailure(
          "version_conflict",
          "Decision candidate changed before confirmation completed",
        );
      }
      const currentConflicts = decisionConflicts(transactionalDb, projectId, current.decisionKey);
      if (currentConflicts.length > 0 && input.conflictResolution !== "keep_both") {
        return domainFailure(
          "version_conflict",
          "A confirmed decision already uses this decision key",
          {
            details: conflictDetails(current, currentConflicts),
          },
        );
      }
      const timestamp = now();
      const memory = createCreativeMemory(transactionalDb, context, {
        kind: "decision",
        title: current.title,
        content: current.content,
        decisionKey: current.decisionKey,
        sourceSessionId: current.sessionId,
        sourceTurnId: current.turnId,
        candidateFingerprint: current.fingerprint,
        confirmedAt: timestamp,
        confirmedBy: human.value,
      });
      if (!memory.ok) return memory;
      const changed = tx
        .update(agentDecisionCandidates)
        .set({
          status: "confirmed",
          confirmedMemoryId: memory.value.id,
          confirmedAt: timestamp,
          confirmedBy: human.value,
          updatedAt: timestamp,
        })
        .where(
          and(
            eq(agentDecisionCandidates.projectId, projectId),
            eq(agentDecisionCandidates.id, candidateId),
            eq(agentDecisionCandidates.status, "provisional"),
          ),
        )
        .run();
      if (changed.changes !== 1) {
        throw new Error("candidate confirmation compare-and-set failed");
      }
      const confirmed = ownedCandidate(transactionalDb, projectId, candidateId);
      if (!confirmed) throw new Error("confirmed candidate could not be read back");
      const decision = ownedDecision(transactionalDb, projectId, memory.value.id);
      if (!decision) throw new Error("confirmed decision could not be read back");
      return domainSuccess({ candidate: confirmed, decision }, [
        ...memory.changes,
        projectChange("agent_history", { projectId, objectId: candidateId }),
      ]);
    });
  } catch {
    return domainFailure("operation_failed", "Decision confirmation could not be committed", {
      retryable: true,
    });
  }
  if (result.ok) traceWrite(context, "confirm_candidate", candidateId, "confirmed");
  return result;
}

/** 列出项目内全部已确认决策，按确认时间倒序；不含其他 `kind` 的记忆行。 */
export function listConfirmedDecisions(
  db: MuvkaDb,
  context: OperationContext,
): DomainResult<ConfirmedDecision[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess(
    db
      .select()
      .from(creativeMemory)
      .where(and(eq(creativeMemory.projectId, projectId), eq(creativeMemory.kind, "decision")))
      .orderBy(desc(creativeMemory.confirmedAt), desc(creativeMemory.createdAt))
      .all(),
  );
}

/** 取单条已确认决策；不存在或不属于本项目都返回 `not_found`。 */
export function getConfirmedDecision(
  db: MuvkaDb,
  context: OperationContext,
  decisionId: string,
): DomainResult<ConfirmedDecision> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const decision = ownedDecision(db, projectId, decisionId);
  return decision ? domainSuccess(decision) : domainFailure("not_found", "Decision not found");
}

/** 删除候选，不限状态；按项目 + id 删，返回删除行数，0 行也算成功且不发变更。 */
export function deleteDecisionCandidate(
  db: MuvkaDb,
  context: OperationContext,
  candidateId: string,
  actorId: string,
): DomainResult<{ count: number }> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, actorId);
  if (!human.ok) return human;
  const result = db
    .delete(agentDecisionCandidates)
    .where(
      and(
        eq(agentDecisionCandidates.projectId, projectId),
        eq(agentDecisionCandidates.id, candidateId),
      ),
    )
    .run();
  if (result.changes > 0) traceWrite(context, "delete_candidate", candidateId, "deleted");
  return domainSuccess(
    { count: result.changes },
    result.changes > 0
      ? [projectChange("agent_history", { projectId, objectId: candidateId })]
      : [],
  );
}

/**
 * 删除已确认决策；不存在时按幂等成功返回 `{ count: 0 }`。
 *
 * 实际删除走 {@link deleteCreativeMemory}，与小说记忆共用同一套表与审计口径。
 */
export function deleteConfirmedDecision(
  db: MuvkaDb,
  context: OperationContext,
  decisionId: string,
  actorId: string,
): DomainResult<{ count: number }> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const human = requireHuman(context, actorId);
  if (!human.ok) return human;
  if (!ownedDecision(db, projectId, decisionId)) {
    return domainSuccess({ count: 0 }, [], { reused: true });
  }
  const result = deleteCreativeMemory(db, context, [decisionId]);
  if (result.ok && result.value.count > 0) {
    traceWrite(context, "delete_confirmed_decision", decisionId, "deleted");
  }
  return result;
}

/** 会话复制写入的候选行：由调用方（会话复制契约）算好全部字段，状态与确认信息原样带过来。 */
export type CopiedDecisionCandidateRow = typeof agentDecisionCandidates.$inferInsert;

/**
 * 把已重映射的候选行写进调用方事务，返回写入行数。
 * 不做幂等判重（新会话 id 让幂等键天然不冲突）、不记审计：复制不是新的决策产生。
 */
export function copyDecisionCandidates(
  tx: MuvkaDb | DbTransaction,
  rows: readonly CopiedDecisionCandidateRow[],
): number {
  if (rows.length === 0) return 0;
  tx.insert(agentDecisionCandidates)
    .values([...rows])
    .run();
  return rows.length;
}

/**
 * 删除一批轮次上的**暂定**候选（编辑重发截断时）：已确认的是项目记忆事实、已拒绝的是审计，一律保留。
 * 返回删除行数；在调用方事务内执行。
 */
export function deleteProvisionalDecisionCandidatesForTurns(
  tx: MuvkaDb | DbTransaction,
  input: { projectId: string; sessionId: string; turnIds: readonly string[] },
): number {
  if (input.turnIds.length === 0) return 0;
  return tx
    .delete(agentDecisionCandidates)
    .where(
      and(
        eq(agentDecisionCandidates.projectId, input.projectId),
        eq(agentDecisionCandidates.sessionId, input.sessionId),
        eq(agentDecisionCandidates.status, "provisional"),
        inArray(agentDecisionCandidates.turnId, [...input.turnIds]),
      ),
    )
    .run().changes;
}

// 统一产出决策（production decision）是运行事实，既不是 creativeMemory 行，也不是工具审批。
// 上面的旧候选/记忆命令保持原样；这里转出这四个入口，让 HTTP 与 agent 适配层对 RUN 事件流
// 只依赖一个命令 owner，不必为它编造 session/turn id。
export {
  readProductionDecision,
  requestProductionDecision,
  resolveProductionDecision,
  resolveRunDecision,
} from "../productionDecisions";

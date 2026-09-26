/**
 * 运行中的创作决策：以「先 `decision_requested`、后 `decision_resolved`」两条事件记录一次拍板。
 *
 * 事件日志是唯一事实来源，读取时由事件投影出最新答案；旧事件与旧答案永不覆盖。
 * 工具权限与 agent 会话刻意不参与这套模型。
 * 解析决策必须带服务端认证过的用户身份：它由 HTTP/agent 适配层通过操作上下文带外传入，
 * 模型自己给的 `answeredBy` 只用来跟这个身份比对，不作数。
 * 隔离：按 `context.projectId` 校验 `runId` 归属，跨项目一律 `not_found`。
 */

import { createHash } from "node:crypto";
import { type MarkArtLandDb, productionEvents, productionRuns } from "@markartland/db";
import {
  type DecisionAnswer,
  type ResolveRunDecisionInput,
  type RunDecision,
  RunDecisionSchema,
  applyDecisionAnswer,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { appendRunEvent } from "./dataObjects/productionRunCommands";

/** 提出一次决策请求所需的全部内容；`requestId` 是幂等键。 */
export interface RequestProductionDecisionInput {
  runId: string;
  decisionId: string;
  kind: RunDecision["kind"];
  question: string;
  /** 提问时所依据的计划快照 hash；回答时必须回显同一个值，否则判为过期。 */
  snapshotHash: string;
  requestId: string;
}

/** 带认证身份的运行上下文；扩展字段由 HTTP/agent 适配层写入。 */
export interface AuthenticatedProductionContext extends OperationContext {
  /** 认证过的操作人 id，由适配层设置，绝不来自模型输出。 */
  authenticatedActorId?: string;
}

/** 决策命令的结果；`reused` 为真表示命中已有事件，没有新增行。 */
export interface ProductionDecisionResult {
  decision: RunDecision;
  event?: { seq: number; type: string; requestId: string | null };
  reused?: boolean;
}

/**
 * 取操作人 id：显式入参优先，取不到才读上下文里的 `authenticatedActorId`；两者都空返回 `null`。
 * 供适配层在「认证信息与操作上下文分开传」时使用。
 */
function contextActorId(context: OperationContext, explicit?: string): string | null {
  const value = explicit ?? (context as AuthenticatedProductionContext).authenticatedActorId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * 按 `context.projectId` 取运行并校验归属；缺项目返回 `invalid_input`，
 * 运行不存在或不属于该项目统一返回 `not_found`。
 */
function ownedRun(db: MarkArtLandDb, context: OperationContext, runId: string) {
  const projectId = context.projectId?.trim();
  if (!projectId)
    return { error: domainFailure("invalid_input", "projectId is required") } as const;
  const run = db
    .select()
    .from(productionRuns)
    .where(and(eq(productionRuns.id, runId), eq(productionRuns.projectId, projectId)))
    .get();
  if (!run) return { error: domainFailure("not_found", "run not found") } as const;
  return { run } as const;
}

/** 把任意值序列化成 JSON 后取 sha256，用作请求去重指纹。 */
function eventHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * 决策请求的正文指纹。
 * 不含 `createdAtMs`：那个字段由本命令自己填，重放时值不同不能被当成另一次请求。
 */
function requestedDecisionHash(input: RequestProductionDecisionInput): string {
  return eventHash({
    runId: input.runId,
    decisionId: input.decisionId,
    kind: input.kind,
    question: input.question.trim(),
    snapshotHash: input.snapshotHash,
  });
}

/**
 * 从事件日志投影出一条决策的当前状态。
 *
 * 取该 `decisionId` 的第一条 `decision_requested`，有对应 `decision_resolved` 时用
 * `applyDecisionAnswer` 套用答案。返回 `null` 表示「查不到」或「数据坏了」——事件缺失、
 * payload 未过 schema、答案不是对象、套用答案失败都归到这里，调用方按 `not_found` 处理。
 */
function decisionFromEvents(
  db: MarkArtLandDb,
  runId: string,
  decisionId: string,
): { decision: RunDecision; event: typeof productionEvents.$inferSelect } | null {
  const events = db
    .select()
    .from(productionEvents)
    .where(eq(productionEvents.runId, runId))
    .all()
    .sort((a, b) => a.seq - b.seq);
  const requested = events.find(
    (event) =>
      event.type === "decision_requested" &&
      (event.payload as { decisionId?: unknown }).decisionId === decisionId,
  );
  if (!requested) return null;
  const parsed = RunDecisionSchema.safeParse(requested.payload);
  if (!parsed.success) return null;
  const resolved = events.find(
    (event) =>
      event.type === "decision_resolved" &&
      (event.payload as { decisionId?: unknown }).decisionId === decisionId,
  );
  if (!resolved) return { decision: parsed.data, event: requested };
  const body = resolved.payload as { answer?: unknown };
  const answer = body.answer;
  if (!answer || typeof answer !== "object") return null;
  const applied = applyDecisionAnswer({
    decision: parsed.data,
    answer: answer as DecisionAnswer,
    displayedSnapshotHash: parsed.data.snapshotHash,
  });
  if (!applied.ok) return null;
  return { decision: applied.value.decision, event: resolved };
}

/**
 * 校验提问入参：五个必填字段 trim 后都不能为空，再按 `RunDecisionSchema` 组装一条
 * `pending` 决策。`createdAtMs` 在这里取当前时间，只用于事件 payload，不参与去重指纹。
 */
function validateRequest(input: RequestProductionDecisionInput): DomainResult<RunDecision> {
  if (
    !input.runId.trim() ||
    !input.decisionId.trim() ||
    !input.question.trim() ||
    !input.snapshotHash.trim() ||
    !input.requestId.trim()
  ) {
    return domainFailure(
      "invalid_input",
      "runId, decisionId, question, snapshotHash and requestId are required",
    );
  }
  const decision = RunDecisionSchema.safeParse({
    decisionId: input.decisionId,
    runId: input.runId,
    kind: input.kind,
    question: input.question.trim(),
    snapshotHash: input.snapshotHash,
    status: "pending",
    answers: [],
    createdAtMs: Date.now(),
  });
  return decision.success
    ? domainSuccess(decision.data)
    : domainFailure("invalid_input", "production decision failed schema validation", {
        details: decision.error.issues.slice(0, 20),
      });
}

/**
 * 提出一次决策请求，追加一条 `decision_requested` 事件。
 *
 * 幂等：同 `requestId` 且正文指纹一致时返回原事件并标 `reused`，指纹不同则 `version_conflict`；
 * 未带 `requestId` 的新请求但 `decisionId` 已存在时，内容完全一致也按重放返回，
 * 内容不同则 `version_conflict`。响应里的 `event` 是该决策当前代表事件的序号/类型/请求 id。
 */
export function requestProductionDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  input: RequestProductionDecisionInput,
): DomainResult<ProductionDecisionResult> {
  const runCheck = ownedRun(db, context, input.runId);
  if (runCheck.error !== undefined) return runCheck.error;
  const parsed = validateRequest(input);
  if (!parsed.ok) return parsed;
  const priorRequest = db
    .select()
    .from(productionEvents)
    .where(
      and(eq(productionEvents.runId, input.runId), eq(productionEvents.requestId, input.requestId)),
    )
    .get();
  const bodyHash = requestedDecisionHash(input);
  if (priorRequest) {
    if (priorRequest.requestHash !== bodyHash) {
      return domainFailure(
        "version_conflict",
        "same requestId was used for different decision content",
        {
          retryable: false,
        },
      );
    }
    const existing = decisionFromEvents(db, input.runId, input.decisionId);
    if (!existing)
      return domainFailure("operation_failed", "decision event could not be projected");
    return domainSuccess(
      {
        decision: existing.decision,
        event: {
          seq: existing.event.seq,
          type: existing.event.type,
          requestId: existing.event.requestId,
        },
        reused: true,
      },
      [],
      { reused: true },
    );
  }
  const existingDecision = decisionFromEvents(db, input.runId, input.decisionId);
  if (existingDecision) {
    const same =
      existingDecision.decision.kind === input.kind &&
      existingDecision.decision.question === input.question.trim() &&
      existingDecision.decision.snapshotHash === input.snapshotHash;
    if (!same)
      return domainFailure(
        "version_conflict",
        "decisionId already identifies different decision content",
      );
    return domainSuccess(
      {
        decision: existingDecision.decision,
        event: {
          seq: existingDecision.event.seq,
          type: existingDecision.event.type,
          requestId: existingDecision.event.requestId,
        },
        reused: true,
      },
      [],
      { reused: true },
    );
  }
  const event = appendRunEvent(db, {
    runId: input.runId,
    projectId: runCheck.run.projectId,
    type: "decision_requested",
    payload: parsed.value as unknown as Record<string, unknown>,
    actor: context.actor,
    requestId: input.requestId,
    requestHash: bodyHash,
  });
  if (!event.ok) return event;
  return domainSuccess({
    decision: parsed.value,
    event: { seq: event.value.seq, type: event.value.type, requestId: event.value.requestId },
  });
}

/**
 * 只读投影一条决策的当前状态，不写事件。
 * 决策不存在或事件损坏都返回 `not_found`（错误信息里说明了这两种可能）。
 */
export function readProductionDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  runId: string,
  decisionId: string,
): DomainResult<ProductionDecisionResult> {
  const runCheck = ownedRun(db, context, runId);
  if (runCheck.error !== undefined) return runCheck.error;
  const projected = decisionFromEvents(db, runId, decisionId);
  if (!projected) return domainFailure("not_found", "production decision not found or is corrupt");
  return domainSuccess({
    decision: projected.decision,
    event: {
      seq: projected.event.seq,
      type: projected.event.type,
      requestId: projected.event.requestId,
    },
  });
}

/**
 * 用服务端认证过的用户身份解析一条待决决策，追加 `decision_resolved` 事件。
 *
 * 前置条件：`context.actor` 必须是 `"user"`，且能取到认证 id（`authenticatedActorId` 或
 * 第四个参数），答案里的 `answeredBy` 必须与之相等——这三条防的是模型假冒用户拍板。
 * 幂等键是 `${context.operationId}:decision:${decisionId}`：同键同正文返回原事件并标
 * `reused`，同键不同正文 `version_conflict`。
 * 失败语义：回显的快照 hash 与提问时不一致、或决策已经解析过，都由 `applyDecisionAnswer`
 * 给出 `stale_revision`，这里映射成 `version_conflict`；其余校验失败映射成 `invalid_input`。
 * 两个参数都失败时返回不可重试错误。
 */
export function resolveRunDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ResolveRunDecisionInput,
  authenticatedActorId?: string,
): DomainResult<ProductionDecisionResult> {
  const runCheck = ownedRun(db, context, input.runId);
  if (runCheck.error !== undefined) return runCheck.error;
  if (context.actor !== "user") {
    return domainFailure(
      "invalid_transition",
      "only an authenticated user can resolve a production decision",
    );
  }
  const actorId = contextActorId(context, authenticatedActorId);
  if (!actorId) {
    return domainFailure(
      "invalid_transition",
      "authenticated user identity is required to resolve a decision",
    );
  }
  if (input.answer.answeredBy !== actorId) {
    return domainFailure(
      "invalid_transition",
      "decision answer identity does not match the authenticated user",
    );
  }
  const requestId = `${context.operationId}:decision:${input.decisionId}`;
  const requestHash = eventHash({
    decisionId: input.decisionId,
    answer: input.answer,
    displayedSnapshotHash: input.displayedSnapshotHash,
  });
  const existingEvent = db
    .select()
    .from(productionEvents)
    .where(and(eq(productionEvents.runId, input.runId), eq(productionEvents.requestId, requestId)))
    .get();
  if (existingEvent) {
    if (existingEvent.requestHash !== requestHash)
      return domainFailure(
        "version_conflict",
        "decision resolution request was reused with different content",
      );
    const projected = decisionFromEvents(db, input.runId, input.decisionId);
    return projected
      ? domainSuccess(
          {
            decision: projected.decision,
            event: {
              seq: projected.event.seq,
              type: projected.event.type,
              requestId: projected.event.requestId,
            },
            reused: true,
          },
          [],
          { reused: true },
        )
      : domainFailure("operation_failed", "decision resolution could not be projected");
  }
  const current = decisionFromEvents(db, input.runId, input.decisionId);
  if (!current) return domainFailure("not_found", "production decision not found");
  const applied = applyDecisionAnswer({
    decision: current.decision,
    answer: input.answer,
    displayedSnapshotHash: input.displayedSnapshotHash,
  });
  if (!applied.ok) {
    return domainFailure(
      applied.code === "stale_revision" ? "version_conflict" : "invalid_input",
      applied.message,
      {
        retryable: false,
        details: applied.details,
      },
    );
  }
  const event = appendRunEvent(db, {
    runId: input.runId,
    projectId: runCheck.run.projectId,
    type: "decision_resolved",
    payload: {
      decisionId: input.decisionId,
      displayedSnapshotHash: input.displayedSnapshotHash,
      answer: input.answer,
    },
    actor: actorId,
    requestId,
    requestHash,
  });
  if (!event.ok) return event;
  return domainSuccess({
    decision: applied.value.decision,
    event: { seq: event.value.seq, type: event.value.type, requestId: event.value.requestId },
  });
}

/** `resolveRunDecision` 的别名，对齐 HTTP 适配层使用的 RUN 契约命名。 */
export const resolveProductionDecision = resolveRunDecision;

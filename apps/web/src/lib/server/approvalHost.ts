/**
 * 工具审批的宿主侧实现：危险工具的审批请求落库、用 HMAC 签名发放凭证、以及人工决策的原子登记。
 *
 * 数据通道：agent 工具调用 → {@link createApprovalContext}（`request`）→ `approvalEvents` 事件行
 * → 审批接口 → {@link decideApproval} 发凭证 → agent 侧核验后执行。
 * 模型：凭证类状态只追加事件行，不更新旧行；当前状态由 `aggregateApprovalEvents` 聚合得出。
 * 安全：
 *   1. 签名密钥来自 Data Root 下的 `security/approval-signing.key`，首次使用时生成并以 0600 落盘；
 *      测试环境用固定值，避免并行测试互相等待文件生成。
 *   2. 决策必须在单个事务里「聚合校验 + 追加终态行」，否则两次并发点击可能都读到 requested 并都放行。
 *   3. 项目不匹配返回 403；请求不存在返回 404；非 requested 状态返回 409。
 * 时序：请求默认 5 分钟过期（`APPROVAL_TTL_MS`）；过期后决策会把该请求标成 `expired` 再报 409。
 */

import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type ApprovalSessionEvent,
  type ToolApprovalContext,
  type ToolApprovalCredential,
  createToolApprovalCredential,
} from "@markartland/agent";
import {
  type MarkArtLandDb,
  aggregateApprovalEvents,
  approvalEvents,
  dataPath,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";

/** 审批请求有效期，单位毫秒；超过后决策会被拒绝并记为过期。 */
const APPROVAL_TTL_MS = 5 * 60 * 1000;
/** 事件表最小依赖：只需要读和插入事件行（决策事务里用事务对象传入）。 */
type ApprovalEventDb = Pick<MarkArtLandDb, "select" | "insert">;

/** 审批决策失败的稳定 code + HTTP 状态；`code` 同时是响应体里的错误标识。 */
export class ApprovalDecisionError extends Error {
  /** 构造：跑 `Error` 初始化后把 `name` 固定成类名，便于日志与序列化识别。 */
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "ApprovalDecisionError";
  }
}

/**
 * 取（必要时生成）审批签名密钥。
 *
 * 测试环境直接返回固定值：并行测试不能等一次真实的文件生成。
 * 读取失败只有 ENOENT 才继续生成；其它错误（权限、目录损坏）抛 `approval_signing_key_unreadable`，
 * 免得静默换新密钥让历史凭证全部失效。写盘走「临时文件 + rename」保证不出现半截密钥文件。
 */
export function getApprovalSigningSecret(): string {
  if (process.env.VITEST) return "markartland-test-approval-signing-secret";
  const path = dataPath("security", "approval-signing.key");
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("approval_signing_key_unreadable");
    }
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dirname(path), 0o700);
  const secret = randomBytes(32).toString("base64url");
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, secret, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return secret;
}

/** 组装交给 agent 的审批上下文：签名密钥 + 请求落库回调。 */
export function createApprovalContext(db: MarkArtLandDb): ToolApprovalContext {
  return {
    hmacSecret: getApprovalSigningSecret(),
    request: async (input) => createApprovalRequest(db, input),
  };
}

/**
 * 登记一次审批请求，幂等：同一（项目、会话、轮次、工具调用）已有 `requested` 行时直接返回它，
 * 不重复生成 requestId。签名覆盖除 `toolArgs` 之外的请求字段——工具参数可能很大且含秘密，
 * 只签它的哈希（`toolArgsHash`）。
 */
function createApprovalRequest(
  db: MarkArtLandDb,
  input: Parameters<NonNullable<ToolApprovalContext["request"]>>[0],
): ApprovalSessionEvent {
  const existing = db
    .select()
    .from(approvalEvents)
    .where(
      and(
        eq(approvalEvents.projectId, input.projectId),
        eq(approvalEvents.sessionId, input.sessionId),
        eq(approvalEvents.turnId, input.turnId),
        eq(approvalEvents.toolCallId, input.toolCallId),
        eq(approvalEvents.status, "requested"),
      ),
    )
    .get();
  if (existing) return approvalEvent(existing);

  const createdAt = now();
  const expiresAt = createdAt + APPROVAL_TTL_MS;
  const requestId = newId("apr");
  const signature = createHmac("sha256", getApprovalSigningSecret())
    .update(
      JSON.stringify({
        requestId,
        ...input,
        toolArgs: undefined,
        expiresAt,
      }),
    )
    .digest("hex");
  const row = {
    id: newId("ape"),
    requestId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    toolArgsHash: input.toolArgsHash,
    status: "requested",
    expiresAt,
    policyVersion: input.policyVersion,
    signature,
    actor: "system",
    reason: "dangerous_tool_requires_user_approval",
    createdAt,
  } as const;
  db.insert(approvalEvents).values(row).run();
  return approvalEvent(row);
}

/**
 * 人工决策，返回签名凭证。
 *
 * 聚合状态校验与终态登记必须在同一个 SQLite 事务里：否则两次并发点击可能都看到 `requested`，
 * 于是同一个工具调用被放行两次。
 * 失败语义：请求不存在 404；项目不匹配 403；已过期先补一条 `expired` 行再抛 409；
 * 已经是终态（approved/denied/expired/invalidated）抛 `approval_<status>` 409。
 */
export function decideApproval(
  db: MarkArtLandDb,
  requestId: string,
  projectId: string,
  decision: "approved" | "denied",
  actorId: string,
): ToolApprovalCredential {
  // 聚合校验与终态登记必须在同一个 SQLite 事务里，否则两次并发审批点击会都读到
  // `requested`，把同一次工具调用放行两遍。
  let expired = false;
  const credential = db.transaction((tx) => {
    const events = tx
      .select()
      .from(approvalEvents)
      .where(eq(approvalEvents.requestId, requestId))
      .all();
    const currentTime = now();
    const aggregate = aggregateApprovalEvents(events, { now: currentTime });
    const requested = events.find((event) => event.status === "requested");
    if (!requested) throw new ApprovalDecisionError("approval_not_found", 404);
    if (requested.projectId !== projectId) {
      throw new ApprovalDecisionError("approval_project_mismatch", 403);
    }
    if (requested.expiresAt <= currentTime) {
      appendTerminalEvent(tx, requested, "expired", "policy", "approval_expired");
      expired = true;
      return null;
    }
    if (aggregate.status !== "requested") {
      throw new ApprovalDecisionError(`approval_${aggregate.status}`, 409);
    }
    const credential = createToolApprovalCredential(
      {
        requestId,
        status: decision,
        projectId: requested.projectId,
        sessionId: requested.sessionId,
        turnId: requested.turnId,
        toolCallId: requested.toolCallId,
        toolName: requested.toolName,
        toolArgsHash: requested.toolArgsHash,
        expiresAt: requested.expiresAt,
        policyVersion: requested.policyVersion,
      },
      getApprovalSigningSecret(),
    );
    tx.insert(approvalEvents)
      .values({
        ...eventFields(requested),
        id: newId("ape"),
        status: decision,
        signature: credential.signature,
        actor: "user",
        reason: `${decision}_by_authenticated_user:${actorId}`,
        createdAt: currentTime,
      })
      .run();
    return credential;
  });
  if (expired || !credential) throw new ApprovalDecisionError("approval_expired", 409);
  return credential;
}

/**
 * 标记凭证已被消费（该次工具调用已执行），防止重放。
 * 请求不存在时静默返回；已有终态时靠主键冲突跳过，不覆盖既有决策。
 */
export function consumeApproval(db: MarkArtLandDb, credential: ToolApprovalCredential): void {
  const requested = db
    .select()
    .from(approvalEvents)
    .where(eq(approvalEvents.requestId, credential.requestId))
    .get();
  if (!requested) return;
  appendTerminalEvent(db, requested, "invalidated", "policy", "approval_consumed");
}

/** 追加一条终态事件（`expired` / `invalidated`），签名与请求行一致；重复追加由主键冲突忽略。 */
function appendTerminalEvent(
  db: ApprovalEventDb,
  requested: typeof approvalEvents.$inferSelect,
  status: "expired" | "invalidated",
  actor: "policy" | "system",
  reason: string,
): void {
  const credential = createToolApprovalCredential(
    {
      requestId: requested.requestId,
      status,
      projectId: requested.projectId,
      sessionId: requested.sessionId,
      turnId: requested.turnId,
      toolCallId: requested.toolCallId,
      toolName: requested.toolName,
      toolArgsHash: requested.toolArgsHash,
      expiresAt: requested.expiresAt,
      policyVersion: requested.policyVersion,
    },
    getApprovalSigningSecret(),
  );
  db.insert(approvalEvents)
    .values({
      ...eventFields(requested),
      id: newId("ape"),
      status,
      signature: credential.signature,
      actor,
      reason,
      createdAt: now(),
    })
    .onConflictDoNothing()
    .run();
}

/** 从已有事件行复制定位字段与签名载荷字段，避免新事件漏带某个维度。 */
function eventFields(row: typeof approvalEvents.$inferSelect) {
  return {
    requestId: row.requestId,
    projectId: row.projectId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    toolArgsHash: row.toolArgsHash,
    expiresAt: row.expiresAt,
    policyVersion: row.policyVersion,
  };
}

/** 事件行 → 会话事件；只暴露协议需要的字段，不带 actor 与签名。 */
function approvalEvent(row: typeof approvalEvents.$inferSelect): ApprovalSessionEvent {
  return {
    requestId: row.requestId,
    status: row.status as ApprovalSessionEvent["status"],
    projectId: row.projectId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    expiresAt: row.expiresAt,
    reason: row.reason ?? undefined,
  };
}

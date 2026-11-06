/**
 * 上下文钉（`agent_context_pins`）的命令口：把会话转写里的某条消息钉进 agent 上下文，
 * 以及停用、改序和删除已有的钉。
 *
 * 数据通道：`agent_sessions.transcript` → 本模块按 `messageId` 取正文写快照 → 召回侧读钉。
 * 隔离：每个入口先经 {@link resolveScope} 校验项目归属与会话属于该项目，命中不了一律
 * `not_found`；查询一律带 `projectId`，按 id 直接定位的改/删也会再用行上的会话与剧集回查
 * 作用域，跨项目的 id 既改不动也删不掉，还不泄漏它是否存在。
 * 作用域约定：`episodeId` 用空串表示项目/会话级（与 `agent_context_pins.episode_id` 一致），
 * 不用 null。
 * 快照与 `contentHash` 只用来判断原文是否已变，读正文始终以会话转写为准。
 * 不变量：本文件是 `agentContextPins` 唯一的写 owner；被
 * `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描，
 * 注释里不得出现调用形态的表写入。
 */

import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MuvkaDb,
  agentContextPins,
  agentSessions,
  projects,
  scriptEpisodes,
} from "@muvka/db";
import { newId, now, projectChange } from "@muvka/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { type AgentTranscriptMessage, normalizeAgentTranscript } from "../agentTranscript";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** 钉的作用域：会话必填；剧集可选，省略即项目/会话级。 */
export interface ContextPinScope {
  sessionId: string;
  /** 省略即项目/会话级作用域；给了 id 就一定按当前项目校验归属。 */
  episodeId?: string;
}

/** {@link pinContextMessage} 的入参。 */
export interface PinContextMessageInput extends ContextPinScope {
  /** 目标消息 id；写入时必须仍存在于会话转写里，否则返回 `not_found`。 */
  messageId: string;
  /** 钉在上下文里的位置，从 0 起；省略时新建行用 0，已存在的行保持原序。 */
  order?: number;
}

/** {@link updateContextPin} 的补丁；两个字段都是可选，但至少要给一个。 */
export interface UpdateContextPinInput {
  /** 停用后钉不再进上下文但行与快照保留；两个字段都不给返回 `invalid_input`。 */
  enabled?: boolean;
  /** 新顺序，从 0 起的整数。 */
  order?: number;
}

/** 钉的对外视图：行字段 + 实时正文；正文不可用时只标状态，不回落快照。 */
export interface ContextPinView {
  id: string;
  projectId: string;
  sessionId: string;
  episodeId: string;
  messageId: string;
  enabled: boolean;
  /** 上下文顺序，从 0 起；列表按它升序、同序再按创建时间与 id 稳定排序。 */
  order: number;
  /** 创建时刻，epoch 毫秒。 */
  createdAt: number;
  /** 最后变更时刻，epoch 毫秒；无实质变化时不刷新。 */
  updatedAt: number;
  /** 消息正文的实时快照；`unavailable` 表示源消息已从转写里消失，快照不能顶替原文。 */
  message: { state: "available"; content: string } | { state: "unavailable" };
}

type ScopeResolution = {
  projectId: string;
  sessionId: string;
  /** 已归一化：空串表示项目/会话级作用域。 */
  episodeId: string;
  transcript: ReturnType<typeof normalizeAgentTranscript>;
};

/** 失败判定只认 `ok === false` 这个判别字段，不看对象上有没有 `code` 之类的键。 */
function isDomainFailure(value: ScopeResolution | DomainFailure): value is DomainFailure {
  return (value as DomainFailure).ok === false;
}

/** 取必填 id：去空白后为空返回 `invalid_input`，调用方按 `typeof` 收窄成功分支。 */
function requiredId(value: string | undefined, label: string): string | DomainFailure {
  const id = value?.trim();
  return id || domainFailure("invalid_input", `${label} is required`);
}

/** 顺序必须是 ≥ 0 的整数；小数、负数、NaN 一律拒绝。 */
function validOrder(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value >= 0;
}

/**
 * 校验项目与会话归属，并取出会话转写，供后续所有命令复用。
 *
 * 失败语义：`projectId`/`sessionId` 缺失或空白 `invalid_input`；项目、会话、剧集任一
 * 不在该项目下都是 `not_found`（不区分「不存在」与「属于别人」）。
 * 已软删（`deletedAt !== 0`）的会话与不存在同等处理。
 */
function resolveScope(
  db: MuvkaDb,
  context: OperationContext,
  scope: ContextPinScope,
): ScopeResolution | DomainFailure {
  const projectId = requiredId(context.projectId, "projectId");
  if (typeof projectId !== "string") return projectId;
  const sessionId = requiredId(scope.sessionId, "sessionId");
  if (typeof sessionId !== "string") return sessionId;
  const episodeId = scope.episodeId?.trim() ?? "";
  if (scope.episodeId !== undefined && !episodeId) {
    return domainFailure("invalid_input", "episodeId must not be blank when provided");
  }
  if (!db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get()) {
    return domainFailure("not_found", "Project not found");
  }
  const session = db
    .select({ transcript: agentSessions.transcript })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, sessionId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  if (!session) return domainFailure("not_found", "Agent session not found");
  if (
    episodeId &&
    !db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
      .get()
  ) {
    return domainFailure("not_found", "Episode not found");
  }
  return {
    projectId,
    sessionId,
    episodeId,
    transcript: normalizeAgentTranscript(session.transcript),
  };
}

/** 在归一化后的转写里按 id 找消息；找不到返回 `undefined`（调用方据此返回 `not_found`）。 */
function messageById(
  transcript: ReturnType<typeof normalizeAgentTranscript>,
  messageId: string,
): AgentTranscriptMessage | undefined {
  return transcript.messages.find((message) => message.id === messageId);
}

/** 把钉行投影成视图；正文取实时转写，取不到就标 `unavailable`，不回落快照。 */
function pinView(
  pin: typeof agentContextPins.$inferSelect,
  transcript: ReturnType<typeof normalizeAgentTranscript>,
): ContextPinView {
  const message = messageById(transcript, pin.messageId);
  return {
    id: pin.id,
    projectId: pin.projectId,
    sessionId: pin.sessionId,
    episodeId: pin.episodeId,
    messageId: pin.messageId,
    enabled: pin.enabled,
    order: pin.order,
    createdAt: pin.createdAt,
    updatedAt: pin.updatedAt,
    message: message ? { state: "available", content: message.content } : { state: "unavailable" },
  };
}

/** 钉操作的变更通知；`objectId` 只在确有行变更时带上。 */
function pinChange(projectId: string, pinId?: string) {
  return [projectChange("agent_history", { projectId, ...(pinId ? { objectId: pinId } : {}) })];
}

/**
 * 钉住一条消息；只有写入时仍在转写里的消息才钉得上。
 *
 * 幂等：同作用域同消息重复调用复用原有的钉（并应用显式传入的 `order`），不会产生重复行，
 * 状态本来就一致时 `reused: true` 且不改 `updatedAt`。已停用的钉再次调用会被重新启用。
 * 只在新建行时写 `snapshot`/`contentHash`；复用路径不刷新快照，快照落后于转写是正常的，
 * 读正文一律以转写为准。副作用：写一行 `agent_context_pins`。
 */
export function pinContextMessage(
  db: MuvkaDb,
  context: OperationContext,
  input: PinContextMessageInput,
): DomainResult<ContextPinView> {
  const scope = resolveScope(db, context, input);
  if (isDomainFailure(scope)) return scope;
  const messageId = requiredId(input.messageId, "messageId");
  if (typeof messageId !== "string") return messageId;
  if (input.order !== undefined && !validOrder(input.order)) {
    return domainFailure("invalid_input", "order must be a non-negative integer");
  }
  const message = messageById(scope.transcript, messageId);
  if (!message) return domainFailure("not_found", "Transcript message not found");
  const current = db
    .select()
    .from(agentContextPins)
    .where(
      and(
        eq(agentContextPins.projectId, scope.projectId),
        eq(agentContextPins.sessionId, scope.sessionId),
        eq(agentContextPins.episodeId, scope.episodeId),
        eq(agentContextPins.messageId, messageId),
      ),
    )
    .get();
  if (current) {
    const nextOrder = input.order ?? current.order;
    const unchanged = current.enabled && nextOrder === current.order;
    const updatedAt = unchanged ? current.updatedAt : now();
    if (!unchanged) {
      db.update(agentContextPins)
        .set({ enabled: true, order: nextOrder, updatedAt })
        .where(eq(agentContextPins.id, current.id))
        .run();
    }
    const value = { ...current, enabled: true, order: nextOrder, updatedAt };
    return domainSuccess(
      pinView(value, scope.transcript),
      unchanged ? [] : pinChange(scope.projectId, current.id),
      {
        reused: unchanged,
      },
    );
  }
  const timestamp = now();
  const row = {
    id: newId("pin"),
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    episodeId: scope.episodeId,
    messageId,
    enabled: true,
    order: input.order ?? 0,
    snapshot: message.content,
    contentHash: createHash("sha256").update(message.content, "utf8").digest("hex"),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(agentContextPins).values(row).run();
  return domainSuccess(pinView(row, scope.transcript), pinChange(scope.projectId, row.id));
}

/**
 * 列出某作用域的全部钉（含已停用的），按顺序、创建时间、id 升序。
 * 只读；停用的钉留在结果里由调用方决定是否排除。
 */
export function listContextPins(
  db: MuvkaDb,
  context: OperationContext,
  scopeInput: ContextPinScope,
): DomainResult<ContextPinView[]> {
  const scope = resolveScope(db, context, scopeInput);
  if (isDomainFailure(scope)) return scope;
  const rows = db
    .select()
    .from(agentContextPins)
    .where(
      and(
        eq(agentContextPins.projectId, scope.projectId),
        eq(agentContextPins.sessionId, scope.sessionId),
        eq(agentContextPins.episodeId, scope.episodeId),
      ),
    )
    .orderBy(asc(agentContextPins.order), asc(agentContextPins.createdAt), asc(agentContextPins.id))
    .all();
  return domainSuccess(rows.map((row) => pinView(row, scope.transcript)));
}

/**
 * 改一个钉的启用状态或顺序。
 *
 * 先按 `id + projectId` 取行（跨项目的 id 视为不存在），再用行上的会话/剧集回查作用域，
 * 保证调用方不能借别的项目的作用域改这一行。`enabled` 与 `order` 都没给返回 `invalid_input`。
 * 值没变时 `reused: true` 且不写库、不刷 `updatedAt`。
 */
export function updateContextPin(
  db: MuvkaDb,
  context: OperationContext,
  pinId: string,
  patch: UpdateContextPinInput,
): DomainResult<ContextPinView> {
  const projectId = requiredId(context.projectId, "projectId");
  if (typeof projectId !== "string") return projectId;
  const id = requiredId(pinId, "pinId");
  if (typeof id !== "string") return id;
  if (patch.enabled === undefined && patch.order === undefined) {
    return domainFailure("invalid_input", "enabled or order is required");
  }
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return domainFailure("invalid_input", "enabled must be a boolean");
  }
  if (patch.order !== undefined && !validOrder(patch.order)) {
    return domainFailure("invalid_input", "order must be a non-negative integer");
  }
  const current = db
    .select()
    .from(agentContextPins)
    .where(and(eq(agentContextPins.id, id), eq(agentContextPins.projectId, projectId)))
    .get();
  if (!current) return domainFailure("not_found", "Context pin not found");
  const scope = resolveScope(db, context, {
    sessionId: current.sessionId,
    ...(current.episodeId ? { episodeId: current.episodeId } : {}),
  });
  if (isDomainFailure(scope)) return scope;
  const enabled = patch.enabled ?? current.enabled;
  const order = patch.order ?? current.order;
  const unchanged = enabled === current.enabled && order === current.order;
  const updatedAt = unchanged ? current.updatedAt : now();
  if (!unchanged) {
    db.update(agentContextPins)
      .set({ enabled, order, updatedAt })
      .where(and(eq(agentContextPins.id, id), eq(agentContextPins.projectId, projectId)))
      .run();
  }
  return domainSuccess(
    pinView({ ...current, enabled, order, updatedAt }, scope.transcript),
    unchanged ? [] : pinChange(projectId, id),
    { reused: unchanged },
  );
}

/** 停用是可逆、幂等的取消钉住；硬删除另有 {@link deleteContextPin}。钉不存在也算成功。 */
export function unpinContextMessage(
  db: MuvkaDb,
  context: OperationContext,
  scopeInput: ContextPinScope & { messageId: string },
): DomainResult<{ disabled: boolean; id?: string }> {
  const scope = resolveScope(db, context, scopeInput);
  if (isDomainFailure(scope)) return scope;
  const messageId = requiredId(scopeInput.messageId, "messageId");
  if (typeof messageId !== "string") return messageId;
  const current = db
    .select()
    .from(agentContextPins)
    .where(
      and(
        eq(agentContextPins.projectId, scope.projectId),
        eq(agentContextPins.sessionId, scope.sessionId),
        eq(agentContextPins.episodeId, scope.episodeId),
        eq(agentContextPins.messageId, messageId),
      ),
    )
    .get();
  if (!current) return domainSuccess({ disabled: true }, [], { reused: true });
  if (!current.enabled)
    return domainSuccess({ disabled: true, id: current.id }, [], { reused: true });
  db.update(agentContextPins)
    .set({ enabled: false, updatedAt: now() })
    .where(eq(agentContextPins.id, current.id))
    .run();
  return domainSuccess({ disabled: true, id: current.id }, pinChange(scope.projectId, current.id));
}

/**
 * 硬删除一个钉；删完立刻对同 owner 的所有 list/read 生效，不可恢复。
 * 行不存在时返回 `deleted: false` 且 `reused: true`，当作幂等成功。
 */
export function deleteContextPin(
  db: MuvkaDb,
  context: OperationContext,
  pinId: string,
): DomainResult<{ deleted: boolean; id: string }> {
  const projectId = requiredId(context.projectId, "projectId");
  if (typeof projectId !== "string") return projectId;
  const id = requiredId(pinId, "pinId");
  if (typeof id !== "string") return id;
  const deleted = db
    .delete(agentContextPins)
    .where(and(eq(agentContextPins.id, id), eq(agentContextPins.projectId, projectId)))
    .run().changes;
  return domainSuccess({ deleted: deleted > 0, id }, deleted > 0 ? pinChange(projectId, id) : [], {
    reused: deleted === 0,
  });
}

/** 会话复制 / 项目克隆写入的钉行：由调用方（会话复制契约）算好全部字段。 */
export type CopiedContextPinRow = typeof agentContextPins.$inferInsert;

/**
 * 把已重映射的钉行写进调用方事务，返回写入行数。
 * 不校验作用域、不广播变更：调用方（`prepareAgentSessionCopy` 的 `commit`）负责行内容与事务边界。
 */
export function copyContextPins(
  tx: MuvkaDb | DbTransaction,
  rows: readonly CopiedContextPinRow[],
): number {
  if (rows.length === 0) return 0;
  tx.insert(agentContextPins)
    .values([...rows])
    .run();
  return rows.length;
}

/**
 * 删除落在一批转写消息上的钉（编辑重发截断会话时，被截消息上的钉随之失效），返回删除行数。
 * 只按 `projectId + sessionId + messageId` 删；在调用方事务内执行。
 */
export function deleteContextPinsForMessages(
  tx: MuvkaDb | DbTransaction,
  input: { projectId: string; sessionId: string; messageIds: readonly string[] },
): number {
  if (input.messageIds.length === 0) return 0;
  return tx
    .delete(agentContextPins)
    .where(
      and(
        eq(agentContextPins.projectId, input.projectId),
        eq(agentContextPins.sessionId, input.sessionId),
        inArray(agentContextPins.messageId, [...input.messageIds]),
      ),
    )
    .run().changes;
}

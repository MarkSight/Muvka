/**
 * Agent 用户回合执行器：流式 POST、排队续跑与编辑重发共用的回合主体（D-1003 / D-1004 / D-1005 / D-1008）。
 *
 * 数据通道：路由（鉴权、校验、附件与提及构建、租约准入）→ {@link runAgentUserTurn} → 会话运行时；
 * 事件经 `agentStreamWriter` 写成 data 流，同时落转写（`agentTranscriptStore`）与轮次缓冲（`agentTurnRegistry`）。
 * 无客户端的回合（排队续跑）sink 为 null：事件仍落转写、仍进轮次缓冲（重连 GET 能回放），只是不写 HTTP 流。
 * 边界：模型、工具与提示词在 `agent` / `llm` 里；本文件负责事件路由表、持久化顺序、队列接入与轮次生命周期收尾。
 * 不变量：
 *   1. 事件先落转写、再进轮次缓冲、最后写流；
 *   2. 用量在每条终态路径上都要落一次，且只落一次；
 *   3. 收尾顺序：取消订阅 → 转写落终态 → 释放租约（finish）→ 续跑（`startQueuedAgentTurn`）→ 写流收尾；
 *      `registry.finish` 与续跑的同步部分之间没有 await，入队要么发生在本轮结束前（被本次续跑取走），
 *      要么发生在新轮登记之后（被下一次续跑取走），不会出现「入队成功但无人续跑」；
 *   4. 只在 `completed` 后续跑；`waiting_input` / `failed` / `interrupted` 不续跑；用户取消把未处理的排队写成
 *      「未发送」转写消息、不进 provider 历史（Agent 没收到的话不能被下一轮当成待办指令执行）。
 * 被按源码文本扫描：`apps/web/src/components/agent/agentStreamLifecycle.test.ts`（持久化顺序与收尾）。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_PHASE_DATA_PART_TYPE, AGENT_QUEUE_DATA_PART_TYPE } from "@/lib/agentUiMessage";
import {
  type AgentSessionNotFoundError as AgentSessionNotFoundErrorType,
  ensureEpisodeSkeleton,
  getAgentSession,
  loadAgentTranscript,
  resolveEpisodeId,
  saveAgentSession,
  saveAgentTranscript,
} from "@/lib/server/agent";
import {
  type AgentTurnLease,
  acquireAgentTurnLease,
  agentTurnRegistry,
  handoverAgentTurnLease,
} from "@/lib/server/agentConversationRuntime";
import { truncateAgentConversation } from "@/lib/server/agentConversations";
import { extractDecisionCandidatesFromPersistedTurn } from "@/lib/server/agentDecisionExtraction";
import { createAgentDocStreamBridge } from "@/lib/server/agentDocStream";
import { type EditAnchor, resolveEditAnchor } from "@/lib/server/agentHistoryAnchors";
import { resolveAgentMentionReferences } from "@/lib/server/agentReferenceInputs";
import { createAgentStoryboardStreamBridge } from "@/lib/server/agentStoryboardStream";
import {
  type AgentStreamSink,
  agentUsageAnnotation,
  createAgentStreamWriterState,
  truncateAgentResult,
  writeAgentStreamEvent,
  writeAgentTurnFinish,
} from "@/lib/server/agentStreamWriter";
import {
  type AgentTranscriptAttachment,
  appendAgentTranscriptNotSent,
  beginAgentTranscriptTurn,
} from "@/lib/server/agentTranscript";
import { createAgentTranscriptPersistence } from "@/lib/server/agentTranscriptStore";
import { auditOwner } from "@/lib/server/audit/auditOwner";
import { createAuditTurnListener } from "@/lib/server/audit/auditTurn";
import { serverContext } from "@/lib/server/context";
import {
  consumeAllQueued,
  consumeSteeringInputs,
  countAgentQueue,
} from "@/lib/server/dataObjects/agentQueueCommands";
import {
  type DocumentFormat,
  DocumentTextError,
  extractDocumentText,
  sniffDocumentFormat,
} from "@/lib/server/documentText";
import {
  buildRecordingLlmClient,
  defaultTextModelName,
  resolveTextModelCandidate,
} from "@/lib/server/llm";
import { buildProjectAgentTurnContext } from "@/lib/server/promptInjectionPolicy";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "@/lib/server/providerConfigResolution";
import { visibleProviderDefinitions } from "@/lib/server/providerDefinitions";
import { resolveProviderFileReference } from "@/lib/server/providerReferences";
import { decodeBase64WithinBudget } from "@/lib/server/resourceBudget";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import { listSkills } from "@/lib/server/skills";
import {
  type AgentMessageFile,
  type SessionEvent,
  type WorkflowSurface,
  normalizeSdkErrorCode,
} from "@muvka/agent";
import { dataPath, materializeForProvider, toDataRef } from "@muvka/db";
import type { MuvkaDb } from "@muvka/db";
import {
  MAX_AGENT_ATTACHMENT_BYTES,
  MAX_AGENT_ATTACHMENT_TEXT_CHARS,
  MAX_AGENT_TURN_ATTACHMENT_TEXT_CHARS,
} from "@muvka/shared";
import { z } from "zod";

/** 页面上下文：用来拼项目上下文与工作流 surface；流式 POST、排队入队、续跑回合共用这一份定义。 */
export const AgentTurnContextSchema = z.object({
  stage: z.string(),
  route: z.string().optional(),
  activeTab: z.string().optional(),
  scriptEpisodeId: z.string().optional(),
});

export type AgentTurnContext = z.infer<typeof AgentTurnContextSchema>;

/** 回合收尾的归类：决定要不要续跑排队、要不要把未处理的排队写成「未发送」。 */
export type AgentTurnOutcome =
  | "completed"
  | "waiting_input"
  | "cancelled"
  | "interrupted"
  | "failed";

type AgentRuntime = ReturnType<typeof getAgentSession>;

/** 一次用户回合的全部输入；`message` 是已构建好的模型输入与转写展示文本。 */
export interface AgentUserTurnInput {
  lease: AgentTurnLease;
  /** 认证用户 id，来自 `requireProject` 或入队行，不来自请求体。 */
  actorId: string;
  runtime: AgentRuntime;
  message: {
    /** 交给模型的正文（含 @ 提及展开、附件清单与抽取文本）。 */
    text: string;
    /** 转写里显示的用户原文。 */
    displayText: string;
    transcriptAttachments: AgentAttachmentInput[];
    agentFiles: AgentMessageFile[];
  };
  context?: AgentTurnContext | undefined;
  model: string;
  effort?: string | undefined;
  /** 编辑重发：目标是被改写的那条轮次首条用户消息。 */
  edit?: { messageId: string } | undefined;
}

/** 附件描述：`url` 是 data URL 或 provider 侧引用；`name`/`contentType` 用于落盘命名与提示词。 */
export const AgentAttachmentSchema = z.object({
  name: z.string().optional(),
  contentType: z.string().optional(),
  url: z.string(),
  /** 文档类附件抽出的字数（服务端写入，客户端传来的值会被丢弃）。 */
  extractedChars: z.number().int().nonnegative().optional(),
  /** 抽出的文本是否因预算被截断。 */
  truncated: z.boolean().optional(),
});

/** 附件输入的推断类型。 */
export type AgentAttachmentInput = z.infer<typeof AgentAttachmentSchema>;

/**
 * 会话事件的路由决策表：`ignore` 的事件不进轮次缓冲（重连时回放不到），其余取值当前走同一条路径
 * ——写流对每个事件都执行，转写只跳过 `usage`。`persist`/`serialize`/`buffer` 是语义标注。
 *
 * 类型是 `Record<SessionEvent["type"], …>`，新增事件类型漏登记会编译不过；
 * `agentStreamLifecycle.test.ts` 还逐类型断言键存在，并且要求 approval 为 `serialize`。
 * `usage` 单列是因为用量由 `persistUsage` 在终态统一落库并附模型注解，避免重复计数。
 */
export const STREAM_EVENT_ROUTE_DECISIONS: Record<
  SessionEvent["type"],
  "serialize" | "persist" | "buffer" | "ignore"
> = {
  turn_started: "persist",
  workflow_route: "persist",
  skill_started: "ignore",
  flow_guard: "persist",
  assistant_delta: "serialize",
  assistant_text: "serialize",
  reasoning_delta: "serialize",
  tool_call: "serialize",
  tool_result: "serialize",
  approval: "serialize",
  usage: "buffer",
  state_changed: "serialize",
  user_question: "serialize",
  steer_injected: "serialize",
  compression_started: "ignore",
  compressed: "ignore",
  prewarmed: "ignore",
};

/**
 * 页面 stage 直接当工作流 surface 用；`chat` 与 `tasks` 不属于任何创作阶段，不在白名单里。
 *
 * 白名单是刻意的：未知 stage 返回 undefined，由 agent 侧的阶段表兜底到 `project`，
 * 不把页面传来的任意字符串带进工作流判定。
 */
function workflowSurfaceFromStage(stage: string | undefined): WorkflowSurface | undefined {
  if (
    stage === "novel" ||
    stage === "script" ||
    stage === "production" ||
    stage === "assets" ||
    stage === "canvas" ||
    stage === "tasks"
  ) {
    return stage;
  }
  return undefined;
}

/** 审计要对比「可用技能 vs 本轮实际调用」，这里给出可用技能名；技能源读失败就返回空数组，不抛。 */
function safeListSkillNames(): string[] {
  try {
    return listSkills()
      .filter((s) => s.enabled !== false)
      .map((s) => s.name);
  } catch {
    return [];
  }
}

/** 判断是不是 abort：`DOMException` 的 AbortError，或 name/message 里带 abort 的错误。 */
function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  return err instanceof Error && /abort/i.test(err.name + err.message);
}

/**
 * 只有在调用方同步落好完成的转写快照之后，才启动这个独立的候选提取器。
 *
 * 观察者是刻意脱离主链路的：供应商、解析或存储失败都只是「这次提取没成功，可以重试」，
 * 不能让一轮已完成的对话变成失败。
 */
function triggerDecisionCandidateExtraction(input: {
  db: MuvkaDb;
  projectId: string;
  sessionId: string;
  turnId: string;
  userText: string;
  assistantText: string;
  model: string;
}): void {
  const operationId = `${input.turnId}:decision-extraction`;
  void extractDecisionCandidatesFromPersistedTurn(
    input.db,
    buildRecordingLlmClient(input.db, input.projectId, "agent_decision_extraction"),
    {
      projectId: input.projectId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      state: "completed",
      userText: input.userText,
      assistantText: input.assistantText,
      operationId,
      model: input.model,
    },
  )
    .then((result) => {
      if (!result.ok) {
        console.error(
          `[agent-decision-extraction] operation=${operationId} code=${result.code} retryable=${result.retryable}`,
        );
      }
    })
    .catch((error: unknown) => {
      const errorName = error instanceof Error ? error.name : "unknown";
      console.error(
        `[agent-decision-extraction] operation=${operationId} code=unexpected_error retryable=true error=${errorName}`,
      );
    });
}

/** 无客户端的回合不写 HTTP 流；写入端只需要 `write`。 */
export type AgentTurnSink = AgentStreamSink;

const NULL_SINK: AgentTurnSink = { write() {} };

/** 编辑点判定的结果：可用时带两个域的下标与被改写那条消息的原附件。 */
export type AgentEditPoint =
  | {
      ok: true;
      anchor: Extract<EditAnchor, { ok: true }>;
      attachments: AgentTranscriptAttachment[];
    }
  | { ok: false; reason: string };

/**
 * 用会话内存历史与库内 transcript 解析编辑点（D-1008）。路由在租约内预校验、执行器在截断前再取一次，
 * 判定只有这一份实现。
 */
export function resolveAgentEditPoint(
  projectId: string,
  session: AgentRuntime["session"],
  messageId: string,
): AgentEditPoint {
  const transcript = loadAgentTranscript(projectId, session.sessionId, session.visibleHistory());
  const anchor = resolveEditAnchor(session.history, transcript, messageId);
  if (!anchor.ok) return { ok: false, reason: anchor.reason };
  const target = transcript.messages[anchor.transcriptIndex];
  return { ok: true, anchor, attachments: target?.experimental_attachments ?? [] };
}

/**
 * 把被改写消息的原附件还原成可重新构建的输入：原件在 Data Root 里（落盘时已换成 data ref），
 * 读回成 data URL 走与新上传相同的解码、抽取与预算路径，文档类附件因此能重新抽出文本。
 * 原件已不在磁盘上的附件直接丢弃，不让整次重发失败。
 */
export function loadRetainedAttachments(
  attachments: readonly AgentTranscriptAttachment[],
): AgentAttachmentInput[] {
  const result: AgentAttachmentInput[] = [];
  for (const attachment of attachments) {
    try {
      if (/^data:/i.test(attachment.url)) {
        result.push({ ...attachment, url: attachment.url });
        continue;
      }
      const bytes = readFileSync(materializeForProvider(attachment.url));
      const type = attachment.contentType ?? "application/octet-stream";
      result.push({
        ...(attachment.name ? { name: attachment.name } : {}),
        ...(attachment.contentType ? { contentType: attachment.contentType } : {}),
        url: `data:${type};base64,${bytes.toString("base64")}`,
      });
    } catch {
      // 原件缺失：跳过这一个
    }
  }
  return result;
}

/**
 * 编辑重发的截断（D-1008）：库里同一事务把 provider 历史与 transcript 截到锚点之前、删被截消息的钉与暂定候选，
 * 再把实例上的历史与待续审批同步截掉。被截轮次对项目状态做过的写入不回退（创作状态不在会话里）。
 * 租约已持有，所以实例不会处于运行中；库写成功后才动实例，库失败时实例保持原样。
 */
function applyEditTruncation(
  db: MuvkaDb,
  projectId: string,
  session: AgentRuntime["session"],
  messageId: string,
): void {
  const point = resolveAgentEditPoint(projectId, session, messageId);
  if (!point.ok) throw new Error(`edit_point_unavailable:${point.reason}`);
  truncateAgentConversation(db, {
    projectId,
    sessionId: session.sessionId,
    transcriptIndex: point.anchor.transcriptIndex,
    providerIndex: point.anchor.providerIndex,
  });
  session.truncateBeforeTurn(point.anchor.turnId);
}

/**
 * 回合收尾后的队列语义（D-1004 / D-1005）。路由的三个回合入口都在终态路径上调用它。
 *
 * - `cancelled`：取出全部排队，以「未发送」用户消息追加到 transcript（不进 provider 历史），先于释放租约落库，
 *   这样新一轮拿到租约时读到的已经是写好的转写；
 * - 只有 `completed` 才续跑：队列非空时原子续交当前租约直接启动下一条排队消息，消除释放后再获取的并发抢占空窗；
 *   队列为空或无可用模型时才释放租约；
 * - `waiting_input` 不续跑（续跑会清掉待续的审批快照），`failed` / `interrupted` 不自动重发（等于无人确认地重试同一负载）。
 *
 * `persistence` 是本轮的转写落库器；没有它的入口（审批续跑、非流式）传 null，改走 load → append → save。
 */
export function afterAgentTurn(input: {
  lease: AgentTurnLease;
  outcome: AgentTurnOutcome;
  persistence: Pick<ReturnType<typeof createAgentTranscriptPersistence>, "apply"> | null;
}): { turnId: string; consumedIds: string[] } | null {
  const { lease, outcome } = input;
  const { projectId, sessionId } = lease;
  if (outcome === "cancelled") {
    try {
      const items = consumeAllQueued(serverContext().db, { projectId, sessionId });
      if (items.length > 0) {
        const append = (snapshot: Parameters<typeof appendAgentTranscriptNotSent>[0]) =>
          appendAgentTranscriptNotSent(snapshot, {
            turnId: lease.turnId,
            items: items.map((item) => ({ id: item.id, text: item.text })),
          });
        if (input.persistence) {
          input.persistence.apply(append);
        } else {
          try {
            const { session } = getAgentSession(projectId, sessionId);
            saveAgentTranscript(
              projectId,
              sessionId,
              append(loadAgentTranscript(projectId, sessionId, session.visibleHistory())),
            );
          } catch (transcriptError) {
            console.error("[agent-turn] saving cancelled transcript failed:", transcriptError);
          }
        }
      }
    } catch (error) {
      console.error("[agent-turn] writing not-sent queue messages failed:", error);
    }
  }

  // 非 completed（waiting_input / failed / interrupted / cancelled）不续跑，直接释放租约
  if (outcome !== "completed") {
    lease.release();
    return null;
  }

  // 只有 outcome === "completed" 才续跑：队列非空时优先复用/原子续交当前租约启动下一条排队消息，
  // 消除先释放后获取的并发抢占空窗；仅在队列为空或无待跑项（如无可用模型或 DB 异常）时释放租约。
  try {
    const next = startQueuedAgentTurn(projectId, sessionId, lease);
    if (!next) {
      lease.release();
      return null;
    }
    return next;
  } catch (error) {
    console.error("[agent-turn] after-turn queue continuation failed:", error);
    lease.release();
    return null;
  }
}

/** 续跑的内部信号：没有可用模型，队列保留。 */
class NoModelForQueuedTurn extends Error {}

/**
 * 会话空闲且队列非空时，取出全部排队、开一轮无客户端的回合；未开始返回 null。
 *
 * 全部排队按 `seq` 以空行拼成一条用户消息；`model` / `effort` / `context` / `actorId` 取最后一条，
 * 模型为空回落默认文本模型，仍为空则不开回合、队列保留（客户端看到空闲 + 队列，由用户「立即发送」处理）。
 * 计数、取租约、取出排队之间没有 await；若提供了现有租约（`afterAgentTurn` 成功收尾），则原子续交，
 * 避免释放租约与重新获取之间的并发抢锁空窗。续跑回合在后台执行，异常只记日志；它自己的收尾会再调用
 * {@link afterAgentTurn}，直到队列为空。
 */
export function startQueuedAgentTurn(
  projectId: string,
  sessionId: string,
  existingLease?: AgentTurnLease | null,
): { turnId: string; consumedIds: string[] } | null {
  const { db } = serverContext();
  const scope = { projectId, sessionId };
  let queueCount = 0;
  try {
    queueCount = countAgentQueue(db, scope);
  } catch (error) {
    console.error("[agent-turn] counting agent queue failed:", error);
    return null;
  }
  if (queueCount === 0) return null;

  const lease = existingLease
    ? handoverAgentTurnLease(existingLease)
    : acquireAgentTurnLease(projectId, sessionId);
  if (!lease) return null;

  try {
    const rows = db.transaction((tx) => {
      const taken = consumeAllQueued(tx, scope);
      const last = taken.at(-1);
      if (!last) return taken;
      if (!(last.model ?? defaultTextModelName(db, projectId))) {
        // 抛出让事务回滚，排队条目原样留在库里
        throw new NoModelForQueuedTurn();
      }
      return taken;
    });
    const last = rows.at(-1);
    if (!last) {
      lease.release();
      return null;
    }
    const model = (last.model ?? defaultTextModelName(db, projectId)) as string;
    const text = rows.map((row) => row.text).join("\n\n");
    const context = AgentTurnContextSchema.safeParse(last.context);
    const runtime = getAgentSession(projectId, sessionId);
    void runAgentUserTurn(
      {
        lease,
        actorId: last.actorId,
        runtime,
        message: { text, displayText: text, transcriptAttachments: [], agentFiles: [] },
        context: context.success ? context.data : undefined,
        model,
        effort: last.effort ?? undefined,
      },
      null,
    ).catch((error: unknown) => {
      console.error("[agent-turn] queued turn failed:", error);
    });
    return { turnId: lease.turnId, consumedIds: rows.map((row) => row.id) };
  } catch (error) {
    lease.release();
    if (error instanceof NoModelForQueuedTurn) return null;
    console.error("[agent-turn] starting queued turn failed:", error);
    return null;
  }
}

/** 别名：供外部测试与路由契约调用（与 runAgentUserTurn 同一实现）。 */
export const runInteractiveAgentTurn = runAgentUserTurn;

/**
 * 跑一轮用户回合：召回上下文、审计 trace、会话与转写持久化、文档 / 分镜桥、事件处理、`session.send`，
 * 以及成功 / 中止 / 失败三条收尾与队列续跑。返回回合归类；非用户取消的失败重新抛出，让流写出错误。
 *
 * 租约由调用方取得，本函数负责在每条路径上释放它。`edit` 存在时先做编辑重发的截断（在召回与审计之前）。
 * 取消与失败的语义见文件头；浏览器断开不算取消，轮次要跑完并落库。
 */
export async function runAgentUserTurn(
  input: AgentUserTurnInput,
  sink: AgentTurnSink | null,
): Promise<AgentTurnOutcome> {
  const { lease, actorId, message, context, effort, edit } = input;
  const { session, idle } = input.runtime;
  const { projectId } = lease;
  const out = sink ?? NULL_SINK;
  const effectiveModel = input.model;
  const { db } = serverContext();
  const turn = lease.controller;
  const turnId = lease.turnId;
  let unsubscribeAudit: (() => void) | undefined;
  try {
    if (turn.signal.aborted) {
      lease.release();
      return "cancelled";
    }
    if (edit) applyEditTruncation(db, projectId, session, edit.messageId);

    const recallOperationId = `${turnId}:recall`;
    const projectContext = buildProjectAgentTurnContext(db, projectId, context, {
      operation: {
        actor: "user",
        source: "api",
        operationId: recallOperationId,
      },
      sessionId: session.sessionId,
      ...(context?.scriptEpisodeId ? { episodeId: context.scriptEpisodeId } : {}),
    });
    // 召回失败不能吞掉整轮。`not_found` 是新会话还没落库（`persistTurn` 在召回之后才建会话行）的
    // 常态，不是故障：降级为不带召回的项目上下文继续本轮，并写一条可见的失败说明；其余失败才是
    // 真错误，输出 error part 后结束。
    const recallDegraded = !projectContext.ok && projectContext.code === "not_found";
    if (!projectContext.ok) {
      out.write({
        type: "data-agent_recall",
        transient: true,
        data: {
          status: "failed",
          operationId: recallOperationId,
          turnId,
          code: projectContext.code,
          retryable: projectContext.retryable,
          degraded: recallDegraded,
        },
      });
      console.error(
        `[agent-recall] operation=${recallOperationId} code=${projectContext.code} retryable=${projectContext.retryable} degraded=${recallDegraded}`,
      );
      if (!recallDegraded) {
        out.write({
          type: "error",
          errorText: `agent_recall_failed:${projectContext.code}`,
        });
        lease.release();
        return "failed";
      }
    } else {
      out.write({
        type: "data-agent_recall",
        transient: true,
        data: {
          status: "ready",
          operationId: recallOperationId,
          turnId,
          tokenBudget: projectContext.value.recall.tokenBudget,
          estimatedTokens: projectContext.value.recall.estimatedTokens,
          truncatedCount: projectContext.value.recall.truncatedCount,
          unavailableCount: projectContext.value.recall.unavailableCount,
          counts: projectContext.value.recall.counts,
          archiveState: projectContext.value.recall.archiveState,
          sources: projectContext.value.recall.entries.map((entry) => ({
            source: entry.source,
            sourceId: entry.sourceId,
            sourceLabel: entry.sourceLabel,
            estimatedTokens: entry.estimatedTokens,
          })),
        },
      });
    }
    const turnContextText = projectContext.ok
      ? projectContext.value.text
      : buildProjectAgentTurnContext(db, projectId, context);
    // 为这一轮开审计 trace：本轮做的一切（llm.ts 的模型调用、经审计状态访问的读写、下面的会话
    // 事件）都汇到这一个 traceId 上。
    const auditTrace = auditOwner.openTrace({
      kind: "chat_turn",
      projectId,
      sessionId: session.sessionId,
      userText: message.displayText,
      model: effectiveModel,
      skillsAvailable: safeListSkillNames(),
    });
    const auditTurn = createAuditTurnListener(auditOwner, auditTrace);
    unsubscribeAudit = session.subscribe(auditTurn.listener);

    const state = createAgentStreamWriterState();
    const persistTurn = () => {
      saveAgentSession(projectId, session.sessionId, {
        makeActive: true,
        firstUserText: message.displayText,
      });
    };
    persistTurn();
    const transcript = beginAgentTranscriptTurn(
      loadAgentTranscript(projectId, session.sessionId, session.visibleHistory()),
      {
        turnId,
        content: message.displayText,
        startedAt: lease.startedAt,
        experimental_attachments: message.transcriptAttachments,
      },
    );
    const transcriptPersistence = createAgentTranscriptPersistence({
      initial: transcript,
      save: (snapshot) => {
        try {
          saveAgentTranscript(projectId, session.sessionId, snapshot);
        } catch (error) {
          console.error("[agent-stream] agent transcript persistence failed:", error);
        }
      },
    });
    transcriptPersistence.flush();
    // 把进行中的标记文档镜像到各自面板。桥接一看到新剧集号的 <scriptItem> 开标签就立刻建
    // 骨架行，让这一轮的流 key 用真实 id 而不是 ep#N 占位符——下游按真实 id 订阅的面板
    // 才能在 message-end 的正式落库之前就显示流式输出。
    const docBridge = createAgentDocStreamBridge({
      projectId,
      userText: message.displayText,
      surfaceScriptEpisodeId: context?.scriptEpisodeId,
      onEpisodeNeeded: (episode) => {
        try {
          return ensureEpisodeSkeleton(projectId, episode);
        } catch (err) {
          console.error("[agent-stream] ensureEpisodeSkeleton failed:", err);
          return null;
        }
      },
      // 已经在前几轮建过的剧集：只把 ep#N 翻成真实 id，不再建行。
      onResolveEpisode: (episode) => {
        try {
          return resolveEpisodeId(projectId, episode);
        } catch (err) {
          console.error("[agent-stream] resolveEpisodeId failed:", err);
          return null;
        }
      },
    });
    const storyboardBridge = createAgentStoryboardStreamBridge({ projectId });
    let assistantText = "";
    const handler = (event: SessionEvent) => {
      if (event.type === "skill_started") {
        docBridge.startSkill(event.skillName);
      }
      if (event.type === "assistant_delta") {
        assistantText += event.text;
        // 文档流镜像属于尽力而为：它出错绝不能让整轮失败。
        try {
          docBridge.feed(assistantText);
        } catch (err) {
          console.error("[agent-stream] agent doc stream bridge failed:", err);
        }
      }
      if (event.type === "tool_call") {
        docBridge.feedToolCall(event.call);
        storyboardBridge.feedToolCall(event.call);
      }
      if (event.type === "tool_result") {
        docBridge.settleToolResult(event.callId, event.result);
        storyboardBridge.settleToolResult(event.callId, event.result);
      }
      const decision = STREAM_EVENT_ROUTE_DECISIONS[event.type];
      if (event.type !== "usage") {
        transcriptPersistence.record(
          event,
          event.type === "tool_result"
            ? { displayToolResult: truncateAgentResult(event.result) }
            : {},
        );
      }
      // 先记进实时缓冲再写流：这样中途重连的客户端能回放到它连上之前的所有事件。
      if (decision !== "ignore") agentTurnRegistry.record(projectId, session.sessionId, event);
      if (event.type === "turn_started") persistTurn();
      // 引导注入：取出、入历史、发事件、两域落库是同一条同步调用链，进程不可能在中间处理别的请求。
      if (event.type === "steer_injected") persistTurn();
      if (event.type === "compression_started" || event.type === "compressed") {
        const phase = event.type === "compression_started" ? "compressing" : "running";
        agentTurnRegistry.setPhase(projectId, session.sessionId, turn, phase);
        out.write({ type: AGENT_PHASE_DATA_PART_TYPE, transient: true, data: { phase } });
      }
      writeAgentStreamEvent(out, event, state, { projectId, sessionId: session.sessionId });
      if (event.type === "steer_injected") {
        out.write({
          type: AGENT_QUEUE_DATA_PART_TYPE,
          transient: true,
          data: { kind: "consumed", ids: event.items.map((item) => item.id) },
        });
      }
    };
    const unsubscribe = session.subscribe(handler);
    let usagePersisted = false;
    const persistUsage = () => {
      if (usagePersisted) return;
      usagePersisted = true;
      const usage = agentUsageAnnotation(state, db, projectId, effectiveModel);
      transcriptPersistence.record({ type: "usage", usage: state.totals }, { usage });
    };

    let outcome: AgentTurnOutcome = "failed";
    let failure: unknown = null;
    try {
      await auditOwner.runInTrace(auditTrace, () =>
        session.send(message.text, {
          authenticatedActorId: actorId,
          signal: turn.signal,
          context: turnContextText,
          files: message.agentFiles,
          model: effectiveModel,
          effort,
          surface: workflowSurfaceFromStage(context?.stage),
          scriptEpisodeId: context?.scriptEpisodeId,
          turnId,
          takeSteering: () =>
            consumeSteeringInputs(db, { projectId, sessionId: session.sessionId }),
        }),
      );
      persistTurn();
      persistUsage();
      if (transcriptPersistence.snapshot().turn?.state === "waiting_input") {
        transcriptPersistence.flush();
        outcome = "waiting_input";
      } else {
        transcriptPersistence.finish({ state: "completed", finishedAt: Date.now() });
        const completedTranscript = transcriptPersistence.snapshot();
        const completedTail = completedTranscript.messages.at(-1);
        const persistedAssistantText =
          completedTail?.role === "assistant" ? completedTail.content : "";
        triggerDecisionCandidateExtraction({
          db,
          projectId,
          sessionId: session.sessionId,
          turnId,
          userText: message.displayText,
          assistantText: persistedAssistantText,
          model: effectiveModel,
        });
        outcome = "completed";
      }
      // 文档已经落库了，收掉它们的实时流，让面板从流缓冲切到已提交内容。
      docBridge.finishAll();
      auditTurn.finalizeStreamedText();
      auditOwner.closeTrace(auditTrace, { status: "completed" });
    } catch (err) {
      persistTurn();
      persistUsage();
      // 先把失败前已经流出的内容冲掉，截断或被中止的输出不能丢。
      auditTurn.finalizeStreamedText();
      if (isAbortError(err)) {
        const reason = turn.signal.reason;
        const cancelled =
          reason instanceof Error && /cancelled/i.test(`${reason.name} ${reason.message}`);
        // 稳定的错误 code，让 UI 分得清「用户取消」和「超时/供应商报错」——被 abort 的
        // 轮次一律归为 `cancelled`（normalizeSdkErrorCode 优先看 abort 信号）。
        const errorCode = normalizeSdkErrorCode(err, true);
        transcriptPersistence.finish({
          state: cancelled ? "cancelled" : "interrupted",
          finishedAt: Date.now(),
          errorCode,
        });
        // 被取消的轮次也会留下它已写下的内容，照样收尾。
        docBridge.finishAll();
        storyboardBridge.failAll("turn_interrupted");
        auditOwner.closeTrace(auditTrace, {
          status: cancelled ? "cancelled" : "interrupted",
        });
        outcome = cancelled ? "cancelled" : "interrupted";
      } else {
        const errorMessage = err instanceof Error ? err.message : "agent_error";
        const errorCode = normalizeSdkErrorCode(err, false);
        transcriptPersistence.finish({
          state: "failed",
          finishedAt: Date.now(),
          error: errorMessage,
          errorCode,
        });
        docBridge.failAll(errorMessage);
        storyboardBridge.failAll(errorMessage);
        auditOwner.closeTrace(auditTrace, {
          status: "failed",
          error: errorMessage,
        });
        outcome = "failed";
        failure = err;
      }
    }
    // 收尾：先退订本轮的事件处理器（续跑回合的事件不能漏进旧处理器），再释放租约并续跑。
    transcriptPersistence.flush();
    unsubscribe();
    unsubscribeAudit();
    unsubscribeAudit = undefined;
    // 兜底：如果没有任何分支关掉 trace，这里按 interrupted 关掉，别让它一直挂在 running 上。
    auditOwner.closeTrace(auditTrace, { status: "interrupted" });
    const next = afterAgentTurn({ lease, outcome, persistence: transcriptPersistence });
    idle.touch();
    if (next) {
      out.write({
        type: AGENT_QUEUE_DATA_PART_TYPE,
        transient: true,
        data: { kind: "drained", nextTurnId: next.turnId, consumedIds: next.consumedIds },
      });
    }
    if (outcome === "completed" || outcome === "waiting_input") {
      writeAgentTurnFinish(out, state, db, projectId, effectiveModel);
    }
    if (failure) throw failure;
    return outcome;
  } finally {
    // 兜底：内层 try 之前的同步路径（编辑截断、召回、审计开 trace、会话落库）抛错时，
    // 监听器要退订、租约要释放，否则同会话下一个请求会一直拿不到租约。
    unsubscribeAudit?.();
    lease.release();
  }
}

/**
 * 解析 @ 提及并落盘附件，产出最终交给 agent 的输入。
 *
 * 正文按「@ 提及的引用清单 → 用户附件清单 → 原文」拼成几段；data URL 形式的附件写到
 * `projects/<projectId>/uploads/`（文件名清洗过）后替换成 data-root 引用，转写里存替换后的 url，
 * 避免把 base64 反复写进库。返回的 `transcriptAttachments` 是转写用的形状，
 * `agentFiles` 是真正发给模型的 provider 引用或内联数据。
 */
export async function buildAgentMessage(
  db: MuvkaDb,
  projectId: string,
  content: string,
  attachments: AgentAttachmentInput[],
  modelRef: string | undefined,
): Promise<{
  text: string;
  transcriptAttachments: AgentAttachmentInput[];
  agentFiles: AgentMessageFile[];
}> {
  const sections: string[] = [];
  const transcriptAttachments: AgentAttachmentInput[] = [];
  const agentFiles: AgentMessageFile[] = [];
  const model = resolveProviderReferenceModel(
    db,
    resolveOwnerIdForProject(db, projectId),
    modelRef,
  );

  const referenced = resolveAgentMentionReferences(db, projectId, content);
  if (referenced.text) sections.push(referenced.text);
  for (const ref of referenced.files) {
    const filePart = await resolveAgentAttachmentFile(
      db,
      ref.localRef,
      ref.filename,
      ref.mediaType,
      model,
      ref.sourceKind,
      ref.sourceId,
    );
    if (filePart) agentFiles.push(filePart);
  }

  if (attachments.length > 0) {
    // 第一阶段：解码并判定类别，文档类先抽取；任何一个失败都在这里抛出，此时还没有写任何文件。
    const prepared: PreparedAttachment[] = [];
    for (const att of attachments) {
      prepared.push(await prepareAttachment(att));
    }

    // 第二阶段：全部通过后才落盘，并拼出附件清单与抽取文本段。
    const dir = dataPath("projects", projectId, "uploads");
    mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    const textSections: string[] = [];
    let turnTextBudget = MAX_AGENT_TURN_ATTACHMENT_TEXT_CHARS;
    for (const item of prepared) {
      const { att, name, kind } = item;
      let storedUrl = att.url;
      if (item.bytes) {
        const path = join(dir, `${Date.now()}-${name}`);
        writeFileSync(path, item.bytes, { mode: 0o600 });
        storedUrl = toDataRef(path);
        lines.push(`- ${name} (${kind}) saved at: ${storedUrl}`);
      } else {
        lines.push(`- ${name} (${kind}): ${att.url}`);
      }
      let extraction: { extractedChars: number; truncated: boolean } | null = null;
      if (item.document) {
        const section = composeAttachmentTextSection(
          item.displayName,
          item.document,
          Math.min(MAX_AGENT_ATTACHMENT_TEXT_CHARS, turnTextBudget),
        );
        turnTextBudget -= section.keptChars;
        textSections.push(section.text);
        extraction = { extractedChars: section.totalChars, truncated: section.truncated };
      }
      transcriptAttachments.push({
        ...(att.name ? { name: att.name } : {}),
        ...(att.contentType ? { contentType: att.contentType } : {}),
        url: storedUrl,
        ...(extraction ?? {}),
      });
      // 文档类已抽成文本注入正文，不再把原件转交 provider；其余类别行为不变。
      if (!item.document) {
        const filePart = await resolveAgentAttachmentFile(db, storedUrl, name, kind, model);
        if (filePart) agentFiles.push(filePart);
      }
    }
    sections.push(`[User attachments]\n${lines.join("\n")}`);
    sections.push(...textSections);
  }

  sections.push(content);
  return { text: sections.join("\n\n"), transcriptAttachments, agentFiles };
}

/** 附件在落盘前的可判定失败：状态码与稳定 code 由路由原样返回。 */
export class AgentAttachmentError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly attachment: string,
  ) {
    super(code);
    this.name = "AgentAttachmentError";
  }
}

/** 抽取失败时把附件名挂在错误上，供路由放进 422 响应体。 */
const documentFailureAttachment = new WeakMap<DocumentTextError, string>();

export function attachmentFailureName(error: DocumentTextError): string {
  return documentFailureAttachment.get(error) ?? "attachment";
}

interface PreparedAttachment {
  att: AgentAttachmentInput;
  /** 落盘用的清洗后文件名。 */
  name: string;
  /** 展示用名称（去掉换行与方括号，避免破坏正文段头）。 */
  displayName: string;
  kind: string;
  /** data URL 解码出的字节；非 data URL 为 null。 */
  bytes: Uint8Array | null;
  /** 文档类附件的抽取结果；图片 / 音频 / 视频等为 null。 */
  document: { format: DocumentFormat; text: string } | null;
}

/** 图片 / 音频 / 视频按声明类型直接判为非文档，不做格式嗅探。 */
const MEDIA_CONTENT_TYPE = /^(?:image|audio|video)\//i;

/**
 * 解码一个附件并判定是否文档类；文档类就地抽取文本。
 *
 * 声明为图片 / 音频 / 视频的附件行为与过去一致（只解码）。其余先按字节嗅探格式：嗅探不出受支持格式时，
 * 声明类型为空或 octet-stream 的按非文档处理（保持旧行为），其他声明类型则按文档失败返回 422。
 * 文档类必须是 data URL（文档随请求上传，不接受外链）；抽取失败抛带附件名的 `DocumentTextError`。
 */
async function prepareAttachment(att: AgentAttachmentInput): Promise<PreparedAttachment> {
  const name = (att.name ?? "attachment").replace(/[^\w.\-]/g, "_");
  const displayName = (att.name ?? "attachment").replace(/[\r\n[\]]/g, " ").trim() || "attachment";
  const kind = att.contentType ?? "application/octet-stream";
  const dataUrl = /^data:([^;]*);base64,(.*)$/s.exec(att.url);
  const bytes = dataUrl?.[2]
    ? decodeBase64WithinBudget(dataUrl[2], MAX_AGENT_ATTACHMENT_BYTES, "agent_attachment")
    : null;
  const base = { att, name, displayName, kind, bytes, document: null };
  if (MEDIA_CONTENT_TYPE.test(kind)) return base;

  const genericType = !att.contentType || /^application\/octet-stream$/i.test(att.contentType);
  if (!bytes) {
    // 没有字节可嗅探：声明为通用类型的外链按旧行为放行，明确的文档类声明必须随请求上传。
    if (genericType) return base;
    throw new AgentAttachmentError("attachment_url_unsupported", 400, displayName);
  }
  try {
    await sniffDocumentFormat(bytes, att.name ?? "");
  } catch (error) {
    if (error instanceof DocumentTextError && genericType) return base;
    if (error instanceof DocumentTextError) documentFailureAttachment.set(error, displayName);
    throw error;
  }
  try {
    const extracted = await extractDocumentText({
      bytes,
      fileName: att.name ?? "",
      ...(att.contentType ? { declaredType: att.contentType } : {}),
    });
    return { ...base, document: { format: extracted.format, text: extracted.text } };
  } catch (error) {
    if (error instanceof DocumentTextError) documentFailureAttachment.set(error, displayName);
    throw error;
  }
}

/**
 * 把抽出的文本拼成正文段，按 `limit` 字数在最近的段落边界截断并追加截断标记。
 *
 * 返回实际保留的字数（计入本轮预算）、原文总字数与是否截断。限额为 0 时只给段头与标记。
 */
function composeAttachmentTextSection(
  name: string,
  document: { format: DocumentFormat; text: string },
  limit: number,
): { text: string; keptChars: number; totalChars: number; truncated: boolean } {
  const totalChars = document.text.length;
  const header = `[Attachment text: ${name} — ${document.format}, ${totalChars} chars]`;
  if (totalChars <= limit) {
    return {
      text: `${header}\n${document.text}`,
      keptChars: totalChars,
      totalChars,
      truncated: false,
    };
  }
  const head = document.text.slice(0, Math.max(0, limit));
  // 段落边界：优先截在最后一个空行处；整段没有空行时退到硬截断，保证不会超限。
  const boundary = head.lastIndexOf("\n\n");
  const kept = (boundary > 0 ? head.slice(0, boundary) : head).trimEnd();
  const marker = `[Truncated: first ${kept.length} of ${totalChars} chars. Import the full manuscript from the Novel page.]`;
  return {
    text: kept ? `${header}\n${kept}\n${marker}` : `${header}\n${marker}`,
    keptChars: kept.length,
    totalChars,
    truncated: true,
  };
}

/**
 * 解析附件上传该走哪个 provider/model：按 owner 的启用配置与可见定义调
 * `resolveTextModelCandidate`，结果必须与本轮实际运行的一致，个人连接也算在内。
 *
 * `lastTestAt`/`lastTestOk` 补成 null 只是为了拼出目标函数需要的形状，附件解析不看连接测试状态。
 */
function resolveProviderReferenceModel(
  db: MuvkaDb,
  ownerId: string | null,
  modelRef: string | undefined,
) {
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) => ({
    ...hydrateProviderConfig(entry.config),
    lastTestAt: null,
    lastTestOk: null,
  }));
  return resolveTextModelCandidate(configs, visibleProviderDefinitions(db, ownerId), modelRef);
}

/**
 * 把一个本地引用解析成 provider 侧文件引用或内联数据。
 *
 * 返回 null 表示这个附件不发给模型（没有可用模型，或 provider 既不给引用也不收内联数据）——
 * 单个附件解析不出来只丢它自己，不让整轮失败。
 */
async function resolveAgentAttachmentFile(
  db: MuvkaDb,
  localRef: string,
  filename: string,
  mediaType: string,
  model: ReturnType<typeof resolveProviderReferenceModel>,
  sourceKind = "agent_attachment",
  sourceId = "",
): Promise<AgentMessageFile | null> {
  if (!model) return null;
  const result = await resolveProviderFileReference({
    db,
    localRef,
    filename,
    mediaType,
    providerDef: model.def,
    providerConfig: model.config,
    modelName: model.modelName,
    sourceKind,
    sourceId,
  });
  switch (result.mode) {
    case "provider_reference":
      return {
        mediaType: result.mediaType,
        filename: result.filename,
        providerReference: result.providerReference,
      };
    case "inline":
      return {
        mediaType: result.mediaType,
        filename: result.filename,
        data: result.data,
      };
    default:
      return null;
  }
}

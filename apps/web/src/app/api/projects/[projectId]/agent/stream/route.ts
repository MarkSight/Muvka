/**
 * 流式 Agent 对话：POST 起一轮并回 AI SDK data stream，GET 重连回放进行中的轮次，DELETE 取消。
 *
 * 数据通道：对话面板 → 本路由 → `agent` 的会话运行时；事件经 `agentStreamWriter` 写成 data 流，
 * 同时落转写（`agentTranscriptStore`）与轮次缓冲（`agentTurnRegistry`）。
 * 隔离：`requireProject`；轮次 key 与所有查询都带 `projectId`，别的项目的会话串不进来。
 * 边界：模型、工具与提示词在 `agent`/`llm` 里；本文件负责事件路由表、持久化顺序与轮次生命周期收尾。
 * 不变量：
 *   1. 同一会话同时只有一个活动轮次：新消息会 abort 旧轮次，但要等它的回滚（`settled`）结束再开
 *      新的，否则两份历史会互相覆盖；
 *   2. 浏览器断开不算取消——轮次要跑完并落库，取消只走 DELETE；
 *   3. 事件先落转写、再进轮次缓冲、最后写流；
 *   4. 用量在每条终态路径上都要落一次，且只落一次。
 * 性能/时序：GET 先订阅再首次 flush，游标让重放既不重复也不漏；`maxDuration` 给长轮次留足时间。
 * 被按源码文本扫描：`apps/web/src/components/agent/agentStreamLifecycle.test.ts`（取消与持久化
 * 顺序）、`apps/web/src/lib/server/agentHistoryPersistence.test.ts`（会话才是事实来源）、
 * `scripts/security-policy.test.mjs`（媒体读取必须走有界函数）。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentSessionNotFoundError,
  ensureEpisodeSkeleton,
  getAgentSession,
  loadAgentTranscript,
  resolveEpisodeId,
  saveAgentSession,
  saveAgentTranscript,
} from "@/lib/server/agent";
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { extractDecisionCandidatesFromPersistedTurn } from "@/lib/server/agentDecisionExtraction";
import { createAgentDocStreamBridge } from "@/lib/server/agentDocStream";
import { resolveAgentMentionReferences } from "@/lib/server/agentReferenceInputs";
import { createAgentStoryboardStreamBridge } from "@/lib/server/agentStoryboardStream";
import {
  agentUsageAnnotation,
  createAgentStreamWriterState,
  truncateAgentResult,
  writeAgentStreamEvent,
  writeAgentTurnFinish,
} from "@/lib/server/agentStreamWriter";
import { beginAgentTranscriptTurn } from "@/lib/server/agentTranscript";
import { createAgentTranscriptPersistence } from "@/lib/server/agentTranscriptStore";
import { auditOwner } from "@/lib/server/audit/auditOwner";
import { createAuditTurnListener } from "@/lib/server/audit/auditTurn";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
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
import {
  API_MUTATION_MAX_BYTES,
  RequestBodyError,
  readJsonBody,
} from "@/lib/server/requestSecurity";
import { ResourceBudgetError, decodeBase64WithinBudget } from "@/lib/server/resourceBudget";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import { listSkills } from "@/lib/server/skills";
import {
  type AgentMessageFile,
  type SessionEvent,
  type WorkflowSurface,
  normalizeSdkErrorCode,
} from "@markartland/agent";
import { dataPath, toDataRef } from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
import { MAX_AGENT_ATTACHMENTS, MAX_AGENT_ATTACHMENT_BYTES } from "@markartland/shared";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 本路由单次执行的墙钟上限，单位秒；多轮工具调用可能跑很久，给到 10 分钟。 */
export const maxDuration = 600;

/** 附件描述：`url` 是 data URL 或 provider 侧引用；`name`/`contentType` 用于落盘命名与提示词。 */
const Attachment = z.object({
  name: z.string().optional(),
  contentType: z.string().optional(),
  url: z.string(),
});

/**
 * v5 UI 消息按 part 数组传来：`text` part 装正文，`file` part 装附件（data URL）。
 * 其他 part 类型忽略不计。
 */
const IncomingMessage = z.object({
  role: z.string(),
  parts: z
    .array(z.object({ type: z.string() }).passthrough())
    .max(64)
    .default([]),
});

const Body = z.object({
  /** v5 UI 消息数组；本轮只取最后一条 user 消息，上限 100 条、每条 64 个 part。 */
  messages: z.array(IncomingMessage).min(1).max(100),
  /** 该会话的文本模型覆盖（编码形式 `provider::model`）；缺省时用唯一的全局默认。 */
  model: z.string().nullable().optional(),
  /** 本轮推理力度覆盖；provider 默认值会把它清掉。 */
  effort: z.string().optional(),
  /** 目标会话；缺省时用项目当前活跃会话。 */
  sessionId: z.string().optional(),
  /** 页面上下文，用来拼项目上下文与工作流 surface。 */
  context: z
    .object({
      stage: z.string(),
      route: z.string().optional(),
      activeTab: z.string().optional(),
      scriptEpisodeId: z.string().optional(),
    })
    .optional(),
});

/**
 * 会话事件的路由决策表：`ignore` 的事件不进轮次缓冲（重连时回放不到），其余取值当前走同一条路径
 * ——写流对每个事件都执行，转写只跳过 `usage`。`persist`/`serialize`/`buffer` 是语义标注。
 *
 * 类型是 `Record<SessionEvent["type"], …>`，新增事件类型漏登记会编译不过；
 * `agentStreamLifecycle.test.ts` 还逐类型断言键存在，并且要求 approval 为 `serialize`。
 * `usage` 单列是因为用量由 `persistUsage` 在终态统一落库并附模型注解，避免重复计数。
 */
const STREAM_EVENT_ROUTE_DECISIONS: Record<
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

/**
 * 起一轮流式对话，返回 AI SDK data stream。
 *
 * 鉴权与隔离：`requireProject`；会话归属由 `getAgentSession(projectId, sessionId)` 校验。
 * 输入：body 由 `Body` 校验，读取上限 `API_MUTATION_MAX_BYTES`；本轮只取最后一条 user 消息的
 * text 与 file part，附件数量与单文件大小分别受 `MAX_AGENT_ATTACHMENTS` /
 * `MAX_AGENT_ATTACHMENT_BYTES` 约束。
 * 输出与错误：成功是 `text/event-stream`（`start` → delta/item → 收尾，另有 `data-*` 同步项让
 * 宿主页面刷新被改动的结构化内容），轮次开始就发 `start`，不等第一个 token；失败按稳定 code 返回
 * 404 `not_found`、400 `invalid_input`、400 `empty_message`、413 `too_many_attachments`、
 * 409 `model_not_configured`，附件解码超预算时 413（`ResourceBudgetError.code`）。
 * 副作用：写会话行与转写、开审计 trace、事件进轮次缓冲；工具还会改业务数据。
 * 幂等：不幂等——同一会话再 POST 会顶掉在跑的轮次，被顶掉的那轮落 `interrupted`（只有 DELETE
 * 的取消才落 `cancelled`）。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let raw: unknown;
  try {
    raw = await readJsonBody(req, API_MUTATION_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError)
      return NextResponse.json({ error: error.code }, { status: error.status });
    throw error;
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const last = [...parsed.data.messages].reverse().find((m) => m.role === "user");
  const lastText = last ? messageText(last.parts) : "";
  const lastAttachments = last ? messageAttachments(last.parts) : [];
  if (lastAttachments.length > MAX_AGENT_ATTACHMENTS) {
    return NextResponse.json({ error: "too_many_attachments" }, { status: 413 });
  }
  if (!lastText.trim() && lastAttachments.length === 0) {
    return NextResponse.json({ error: "empty_message" }, { status: 400 });
  }

  const { db } = serverContext();
  // 本轮用哪个模型在路由这里就定死：先看会话级的对话框覆盖，再看唯一的全局默认。
  // 之后显式传给 session.send（session 内部的 resolveModel 只剩最后兜底），保证审计记的就是
  // 实际跑的模型。
  const effectiveModel = parsed.data.model ?? defaultTextModelName(db, projectId);
  // 预检：没有启用的文本 provider 时不要开一轮注定中途报错的流，直接让用户去配模型。
  if (!effectiveModel) {
    return NextResponse.json({ error: "model_not_configured", kind: "text" }, { status: 409 });
  }
  let builtMessage: Awaited<ReturnType<typeof buildAgentMessage>>;
  try {
    builtMessage = await buildAgentMessage(
      db,
      projectId,
      lastText,
      lastAttachments,
      effectiveModel,
    );
  } catch (error) {
    if (error instanceof ResourceBudgetError) {
      return NextResponse.json({ error: error.code, resource: error.resource }, { status: 413 });
    }
    throw error;
  }
  const { text, transcriptAttachments, agentFiles } = builtMessage;

  let agentRuntime: ReturnType<typeof getAgentSession>;
  try {
    agentRuntime = getAgentSession(projectId, parsed.data.sessionId);
  } catch (error) {
    if (error instanceof AgentSessionNotFoundError) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    throw error;
  }
  const { session, idle } = agentRuntime;

  const stream = createUIMessageStream({
    async execute({ writer }) {
      writer.write({ type: "start" });
      // 新消息会 abort 该会话上一轮还在跑的轮次。请求断开不算取消：切页面、关窗口都会关掉
      // 这条流，但轮次应该继续跑完并落库。
      const turn = new AbortController();
      let release!: () => void;
      const settled = new Promise<void>((resolve) => {
        release = resolve;
      });
      // begin 把本轮登记进注册表后，settled 就是同会话下一轮的等待目标；从 begin 到内层 try
      // 之间的同步路径（等上一轮回滚、召回上下文、审计开 trace、会话与转写落库）都可能抛错，
      // 抛错若不收尾：audit 监听器永久挂在会话上、registry 条目永不 finish、settled 永不
      // resolve——同会话下一个 POST 会无限等它的 settled，会话直到进程重启都卡死。外层
      // finally 兜底：任何异常路径都退订已挂的监听器并结算本轮（finish/release 重复调用无害）。
      let unsubscribeAudit: (() => void) | undefined;
      try {
        const activeTurn = agentTurnRegistry.begin({
          projectId,
          sessionId: session.sessionId,
          controller: turn,
          settled,
        });

        // 会话是按对话共享的：必须等被 abort 的那一轮回滚完再开自己的，否则两份历史会互相覆盖。
        await activeTurn.previous?.settled.catch(() => {});
        if (turn.signal.aborted) {
          agentTurnRegistry.finish(projectId, session.sessionId, turn);
          release();
          return;
        }
        const turnId = `${session.sessionId}:${activeTurn.startedAt}`;
        const recallOperationId = `${turnId}:recall`;
        const projectContext = buildProjectAgentTurnContext(db, projectId, parsed.data.context, {
          operation: {
            actor: "user",
            source: "api",
            operationId: recallOperationId,
          },
          sessionId: session.sessionId,
          ...(parsed.data.context?.scriptEpisodeId
            ? { episodeId: parsed.data.context.scriptEpisodeId }
            : {}),
        });
        // 召回失败不能吞掉整轮。`not_found` 是新会话还没落库（`persistTurn` 在召回之后才建会话行）的
        // 常态，不是故障：降级为不带召回的项目上下文继续本轮，并写一条可见的失败说明；其余失败才是
        // 真错误，输出 error part 后结束。
        const recallDegraded = !projectContext.ok && projectContext.code === "not_found";
        if (!projectContext.ok) {
          writer.write({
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
            writer.write({
              type: "error",
              errorText: `agent_recall_failed:${projectContext.code}`,
            });
            agentTurnRegistry.finish(projectId, session.sessionId, turn);
            release();
            return;
          }
        } else {
          writer.write({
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
          : buildProjectAgentTurnContext(db, projectId, parsed.data.context);
        // 为这一轮开审计 trace：本轮做的一切（llm.ts 的模型调用、经审计状态访问的读写、下面的会话
        // 事件）都汇到这一个 traceId 上。
        const auditTrace = auditOwner.openTrace({
          kind: "chat_turn",
          projectId,
          sessionId: session.sessionId,
          userText: lastText,
          model: effectiveModel ?? undefined,
          skillsAvailable: safeListSkillNames(),
        });
        const auditTurn = createAuditTurnListener(auditOwner, auditTrace);
        unsubscribeAudit = session.subscribe(auditTurn.listener);

        const state = createAgentStreamWriterState();
        const persistTurn = () => {
          saveAgentSession(projectId, session.sessionId, {
            makeActive: true,
            firstUserText: lastText,
          });
        };
        persistTurn();
        const transcript = beginAgentTranscriptTurn(
          loadAgentTranscript(projectId, session.sessionId, session.visibleHistory()),
          {
            turnId,
            content: lastText,
            startedAt: activeTurn.startedAt,
            experimental_attachments: transcriptAttachments,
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
          userText: lastText,
          surfaceScriptEpisodeId: parsed.data.context?.scriptEpisodeId,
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
          writeAgentStreamEvent(writer, event, state, { projectId, sessionId: session.sessionId });
        };
        const unsubscribe = session.subscribe(handler);
        let usagePersisted = false;
        const persistUsage = () => {
          if (usagePersisted) return;
          usagePersisted = true;
          const usage = agentUsageAnnotation(state, db, projectId, effectiveModel ?? undefined);
          transcriptPersistence.record({ type: "usage", usage: state.totals }, { usage });
        };

        try {
          await auditOwner.runInTrace(auditTrace, () =>
            session.send(text, {
              authenticatedActorId: project.userId,
              signal: turn.signal,
              context: turnContextText,
              files: agentFiles,
              model: effectiveModel ?? undefined,
              effort: parsed.data.effort,
              surface: workflowSurfaceFromStage(parsed.data.context?.stage),
              scriptEpisodeId: parsed.data.context?.scriptEpisodeId,
              turnId,
            }),
          );
          persistTurn();
          persistUsage();
          if (transcriptPersistence.snapshot().turn?.state === "waiting_input") {
            transcriptPersistence.flush();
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
              userText: lastText,
              assistantText: persistedAssistantText,
              model: effectiveModel,
            });
          }
          writeAgentTurnFinish(writer, state, db, projectId, effectiveModel ?? undefined);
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
            // 被顶掉或被取消的轮次也会留下它已写下的内容，照样收尾。
            docBridge.finishAll();
            storyboardBridge.failAll("turn_interrupted");
            auditOwner.closeTrace(auditTrace, {
              status: cancelled ? "cancelled" : "interrupted",
            });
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
            throw err;
          }
        } finally {
          transcriptPersistence.flush();
          unsubscribe();
          // 兜底：如果没有任何分支关掉 trace，这里按 interrupted 关掉，别让它一直挂在 running 上。
          auditOwner.closeTrace(auditTrace, { status: "interrupted" });
          agentTurnRegistry.finish(projectId, session.sessionId, turn);
          idle.touch();
          release();
        }
      } finally {
        unsubscribeAudit?.();
        agentTurnRegistry.finish(projectId, session.sessionId, turn);
        release();
      }
    },
    onError(error) {
      return error instanceof Error ? error.message : "agent_error";
    },
  });
  return createUIMessageStreamResponse({ stream });
}

/**
 * 重连到一个进行中的轮次（AI SDK v5 的 `experimental_resume()` → GET `?chatId=<sessionId>`）。
 *
 * 鉴权与隔离：`requireProject`；轮次按项目 + 会话 key 查，会话再校验归属。
 * 输入：query `chatId` 是会话 id。
 * 输出：先补发缓冲里的全部事件，再尾随新事件直到该轮 settle，最后补一个收尾事件；客户端把它接回
 * 正在跑的流，而不是拿一份过期的轮询快照。
 * 错误/兜底：没有 `chatId`、没有活动轮次时回 204 No Content——客户端当作「没有可续的流」，
 * 继续用已加载的完整历史；会话真的不存在才回 404 `not_found`。
 * 副作用：无；订阅与退订只动内存。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const sessionId = new URL(req.url).searchParams.get("chatId");
  const turn = sessionId ? agentTurnRegistry.attach(projectId, sessionId) : null;
  if (!sessionId || !turn) {
    // v5 契约：204 No Content 告诉客户端没有可续的流，让它继续用已加载的完整历史。
    return new Response(null, { status: 204 });
  }

  const { db } = serverContext();
  let session: ReturnType<typeof getAgentSession>["session"];
  try {
    ({ session } = getAgentSession(projectId, sessionId));
  } catch (error) {
    if (error instanceof AgentSessionNotFoundError) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    throw error;
  }

  const stream = createUIMessageStream({
    async execute({ writer }) {
      writer.write({ type: "start" });
      const state = createAgentStreamWriterState();
      // `cursor` 在这个会继续增长的缓冲上往前爬。第一次 flush 之前就先订阅，保证快照之后记下的
      // 事件不会漏；游标让每次 flush 幂等，重叠也不会重复发。
      let cursor = 0;
      const flush = () => {
        for (; cursor < turn.events.length; cursor++) {
          const event = turn.events[cursor];
          if (event) writeAgentStreamEvent(writer, event, state, { projectId, sessionId });
        }
      };
      const unsubscribe = session.subscribe(() => flush());

      // 重连的客户端断开后不要继续挂着这条流。
      let onDisconnect!: () => void;
      const disconnected = new Promise<void>((resolve) => {
        onDisconnect = resolve;
        if (req.signal.aborted) resolve();
        else req.signal.addEventListener("abort", onDisconnect, { once: true });
      });

      try {
        flush(); // 先补发已经缓冲的全部事件
        await Promise.race([turn.settled.catch(() => {}), disconnected]);
        flush(); // 再补发 settle 之前最后一刻产生的事件
        if (!req.signal.aborted) writeAgentTurnFinish(writer, state, db, projectId);
      } finally {
        unsubscribe();
        req.signal.removeEventListener("abort", onDisconnect);
      }
    },
    onError(error) {
      return error instanceof Error ? error.message : "agent_error";
    },
  });
  return createUIMessageStreamResponse({ stream });
}

/**
 * 取消一个会话正在跑的轮次（用户点「停止」时前端显式调用）。
 *
 * 鉴权与隔离：`requireProject`；取消按项目 + 会话 key 定位。
 * 输入：query `sessionId` 必填。
 * 输出：`{ok: true}`——只表示取消信号已发出，轮次的清理是异步的，要等它自己收尾。
 * 错误：缺 `sessionId` 400 `session_id_required`；项目不可见 404 `not_found`。
 * 副作用：abort 活动轮次，该轮在转写上落 `cancelled`；没有活动轮次时是空操作。
 * 注意：断开浏览器流不会走到这里——只有这个端点算取消。
 */
export async function DELETE(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(_req.url);
  const sessionId = url.searchParams.get("sessionId");
  if (!sessionId) {
    return NextResponse.json({ error: "session_id_required" }, { status: 400 });
  }
  agentTurnRegistry.cancel(projectId, sessionId);
  return NextResponse.json({ ok: true });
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
  db: MarkArtLandDb;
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

/** 拼接 v5 UI 消息里所有 text part 的正文。 */
function messageText(parts: { type: string }[]): string {
  return parts
    .filter((part): part is { type: "text"; text: string } => {
      return part.type === "text" && typeof (part as { text?: unknown }).text === "string";
    })
    .map((part) => part.text)
    .join("");
}

/**
 * 取 v5 UI 消息的 file part，映射成转写附件形状：`filename` → `name`、`mediaType` →
 * `contentType`；没有 `url` 的 part 直接跳过。
 */
function messageAttachments(parts: { type: string }[]): z.infer<typeof Attachment>[] {
  const attachments: z.infer<typeof Attachment>[] = [];
  for (const part of parts) {
    if (part.type !== "file") continue;
    const file = part as { url?: unknown; filename?: unknown; mediaType?: unknown };
    if (typeof file.url !== "string") continue;
    attachments.push({
      ...(typeof file.filename === "string" ? { name: file.filename } : {}),
      ...(typeof file.mediaType === "string" ? { contentType: file.mediaType } : {}),
      url: file.url,
    });
  }
  return attachments;
}

/**
 * 解析 @ 提及并落盘附件，产出最终交给 agent 的输入。
 *
 * 正文按「@ 提及的引用清单 → 用户附件清单 → 原文」拼成几段；data URL 形式的附件写到
 * `projects/<projectId>/uploads/`（文件名清洗过）后替换成 data-root 引用，转写里存替换后的 url，
 * 避免把 base64 反复写进库。返回的 `transcriptAttachments` 是转写用的形状，
 * `agentFiles` 是真正发给模型的 provider 引用或内联数据。
 */
async function buildAgentMessage(
  db: MarkArtLandDb,
  projectId: string,
  content: string,
  attachments: z.infer<typeof Attachment>[],
  modelRef: string | undefined,
): Promise<{
  text: string;
  transcriptAttachments: z.infer<typeof Attachment>[];
  agentFiles: AgentMessageFile[];
}> {
  const sections: string[] = [];
  const transcriptAttachments: z.infer<typeof Attachment>[] = [];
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
    const dir = dataPath("projects", projectId, "uploads");
    mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    for (const att of attachments) {
      const name = (att.name ?? "attachment").replace(/[^\w.\-]/g, "_");
      const kind = att.contentType ?? "application/octet-stream";
      const dataUrl = /^data:([^;]*);base64,(.*)$/s.exec(att.url);
      let storedUrl = att.url;
      if (dataUrl?.[2]) {
        const path = join(dir, `${Date.now()}-${name}`);
        const bytes = decodeBase64WithinBudget(
          dataUrl[2],
          MAX_AGENT_ATTACHMENT_BYTES,
          "agent_attachment",
        );
        writeFileSync(path, bytes, { mode: 0o600 });
        storedUrl = toDataRef(path);
        lines.push(`- ${name} (${kind}) saved at: ${storedUrl}`);
      } else {
        lines.push(`- ${name} (${kind}): ${att.url}`);
      }
      transcriptAttachments.push({
        ...(att.name ? { name: att.name } : {}),
        ...(att.contentType ? { contentType: att.contentType } : {}),
        url: storedUrl,
      });
      const filePart = await resolveAgentAttachmentFile(db, storedUrl, name, kind, model);
      if (filePart) agentFiles.push(filePart);
    }
    sections.push(`[User attachments]\n${lines.join("\n")}`);
  }

  sections.push(content);
  return { text: sections.join("\n\n"), transcriptAttachments, agentFiles };
}

/**
 * 解析附件上传该走哪个 provider/model：按 owner 的启用配置与可见定义调
 * `resolveTextModelCandidate`，结果必须与本轮实际运行的一致，个人连接也算在内。
 *
 * `lastTestAt`/`lastTestOk` 补成 null 只是为了拼出目标函数需要的形状，附件解析不看连接测试状态。
 */
function resolveProviderReferenceModel(
  db: MarkArtLandDb,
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
  db: MarkArtLandDb,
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

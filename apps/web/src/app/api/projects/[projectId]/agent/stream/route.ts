/**
 * 流式 Agent 对话：POST 起一轮并回 AI SDK data stream，GET 重连回放进行中的轮次，DELETE 取消。
 *
 * 数据通道：对话面板 → 本路由（鉴权、请求体校验、租约准入、附件与提及构建）→ `agentTurnRunner.runAgentUserTurn`
 * → `agent` 的会话运行时；事件经 `agentStreamWriter` 写成 data 流，同时落转写与轮次缓冲（都在执行器里）。
 * 隔离：`requireProject`；轮次 key 与所有查询都带 `projectId`，别的项目的会话串不进来。
 * 边界：模型、工具与提示词在 `agent`/`llm` 里；回合主体、事件路由表、持久化顺序与队列续跑在执行器；
 * 本文件只负责 HTTP 面。
 * 不变量：
 *   1. 同一会话同时只有一个活动轮次：忙时 POST 在开流之前返回 409 `agent_turn_busy`，任何入口都不会顶掉
 *      正在跑的轮次；
 *   2. 浏览器断开不算取消——轮次要跑完并落库，取消只走 DELETE；
 *   3. 编辑重发（`editOf`）在租约内、开流之前校验编辑点，不可用返回 409 `edit_point_unavailable`。
 * 性能/时序：GET 先订阅再首次 flush，游标让重放既不重复也不漏；`maxDuration` 给长轮次留足时间。
 * 被按源码文本扫描：`apps/web/src/components/agent/agentStreamLifecycle.test.ts`（取消与重连）、
 * `apps/web/src/lib/server/agentHistoryPersistence.test.ts`（会话才是事实来源）、
 * `scripts/security-policy.test.mjs`（媒体读取必须走有界函数）。
 */

import { AgentSessionNotFoundError, getAgentSession } from "@/lib/server/agent";
import { acquireAgentTurnLease, agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import {
  createAgentStreamWriterState,
  writeAgentStreamEvent,
  writeAgentTurnFinish,
} from "@/lib/server/agentStreamWriter";
import {
  AgentAttachmentError,
  type AgentAttachmentInput,
  AgentTurnContextSchema,
  attachmentFailureName,
  buildAgentMessage,
  loadRetainedAttachments,
  resolveAgentEditPoint,
  runAgentUserTurn,
} from "@/lib/server/agentTurnRunner";
import { serverContext } from "@/lib/server/context";
import { DocumentTextError } from "@/lib/server/documentText";
import { requireProject } from "@/lib/server/guard";
import { defaultTextModelName } from "@/lib/server/llm";
import {
  API_MUTATION_MAX_BYTES,
  RequestBodyError,
  readJsonBody,
} from "@/lib/server/requestSecurity";
import { ResourceBudgetError } from "@/lib/server/resourceBudget";
import { MAX_AGENT_ATTACHMENTS } from "@muvka/shared";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 本路由单次执行的墙钟上限，单位秒；多轮工具调用可能跑很久，给到 10 分钟。 */
export const maxDuration = 600;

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

const Body = z
  .object({
    /** v5 UI 消息数组；本轮只取最后一条 user 消息，上限 100 条、每条 64 个 part。 */
    messages: z.array(IncomingMessage).min(1).max(100),
    /** 该会话的文本模型覆盖（编码形式 `provider::model`）；缺省时用唯一的全局默认。 */
    model: z.string().nullable().optional(),
    /** 本轮推理力度覆盖；provider 默认值会把它清掉。 */
    effort: z.string().optional(),
    /** 目标会话；缺省时用项目当前活跃会话。 */
    sessionId: z.string().optional(),
    /** 页面上下文，用来拼项目上下文与工作流 surface。 */
    context: AgentTurnContextSchema.optional(),
    /** 编辑重发：目标是某条轮次首条用户消息；必须同时给 `sessionId`。 */
    editOf: z.object({ messageId: z.string().min(1) }).optional(),
  })
  .refine((value) => !value.editOf || Boolean(value.sessionId), { path: ["sessionId"] });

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
 * 409 `model_not_configured`、409 `agent_turn_busy`（会话已有活动轮次）、
 * 409 `edit_point_unavailable`（带 `reason`），附件解码超预算时 413（`ResourceBudgetError.code`）；
 * 文档类附件抽取失败 422 `{ error: <DocumentTextError.code>, attachment }`、文档附件不是 data URL 时 400
 * `attachment_url_unsupported`，这些都发生在轮次开始与任何附件落盘之前。
 * 副作用：取租约、写会话行与转写、开审计 trace、事件进轮次缓冲；工具还会改业务数据。
 * 幂等：不幂等——但绝不顶掉在跑的轮次，忙时直接 409。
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

  let agentRuntime: ReturnType<typeof getAgentSession>;
  try {
    agentRuntime = getAgentSession(projectId, parsed.data.sessionId);
  } catch (error) {
    if (error instanceof AgentSessionNotFoundError) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    throw error;
  }
  const { session } = agentRuntime;

  // 租约准入：会话忙就 409，不开流、不 abort 别人的轮次。之后任何早退都要释放。
  const lease = acquireAgentTurnLease(projectId, session.sessionId);
  if (!lease) return NextResponse.json({ error: "agent_turn_busy" }, { status: 409 });

  let attachments: AgentAttachmentInput[] = lastAttachments;
  const editOf = parsed.data.editOf;
  if (editOf) {
    const point = resolveAgentEditPoint(projectId, session, editOf.messageId);
    if (!point.ok) {
      lease.release();
      return NextResponse.json(
        { error: "edit_point_unavailable", reason: point.reason },
        { status: 409 },
      );
    }
    // 被改写的消息若带附件，沿用原附件；新上传的排在后面
    attachments = [...loadRetainedAttachments(point.attachments), ...lastAttachments];
  }

  let builtMessage: Awaited<ReturnType<typeof buildAgentMessage>>;
  try {
    builtMessage = await buildAgentMessage(db, projectId, lastText, attachments, effectiveModel);
  } catch (error) {
    lease.release();
    if (error instanceof ResourceBudgetError) {
      return NextResponse.json({ error: error.code, resource: error.resource }, { status: 413 });
    }
    if (error instanceof DocumentTextError) {
      return NextResponse.json(
        { error: error.code, attachment: attachmentFailureName(error) },
        { status: 422 },
      );
    }
    if (error instanceof AgentAttachmentError) {
      return NextResponse.json(
        { error: error.code, attachment: error.attachment },
        { status: error.status },
      );
    }
    throw error;
  }

  const stream = createUIMessageStream({
    async execute({ writer }) {
      writer.write({ type: "start" });
      await runAgentUserTurn(
        {
          lease,
          actorId: project.userId,
          runtime: agentRuntime,
          message: {
            text: builtMessage.text,
            displayText: lastText,
            transcriptAttachments: builtMessage.transcriptAttachments,
            agentFiles: builtMessage.agentFiles,
          },
          context: parsed.data.context,
          model: effectiveModel,
          effort: parsed.data.effort,
          ...(editOf ? { edit: editOf } : {}),
        },
        writer,
      );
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
function messageAttachments(parts: { type: string }[]): AgentAttachmentInput[] {
  const attachments: AgentAttachmentInput[] = [];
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

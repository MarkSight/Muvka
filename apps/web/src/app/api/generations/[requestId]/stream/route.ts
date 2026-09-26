/**
 * 生成请求的实时事件流（SSE），把追加写的事件表投影给创作首页。
 *
 * 数据通道：生成 worker → `generation_events`（事实来源）→ 本路由轮询投影 → 前端 hook。
 * 事件顺序（D-023）：开始事件（请求冻结发 `accepted`，尝试推进依次是 `dispatching`/`queued`/
 * `running`）→ 增量（`candidate`/`partial`）→ 终态（`completed`/`failed`/`cancelled` 之一）。
 * 业务事件都带 `id: <seq>`，重连按 `Last-Event-ID`（或 query `lastEventId`，给自建有界重连的
 * EventSource 用）从确认序号之后严格续传，不丢事件也不重复；数据库始终是事实来源，这里只是尽力
 * 而为的实时反馈。
 * 边界：取消 HTTP 请求不会取消底层生成。请求不可见（他人的、不存在的）返回 404。
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  type GenerationEventRow,
  getGenerationRequestForUser,
  listGenerationEvents,
} from "@/lib/server/dataObjects/generationRequestCommands";
import { NextResponse } from "next/server";

/** 路由段配置：事件流每次请求都要动态执行，不能被静态化或缓存。 */
export const dynamic = "force-dynamic";
/** 路由段配置：单条流允许的最长时长，单位秒（Next.js 的 `maxDuration`）。 */
export const maxDuration = 600;

/** 事件表轮询间隔，单位 ms；终态判定与事件投递共用这一轮询。 */
const POLL_INTERVAL_MS = 1_000;
/** 保活心跳间隔，单位 ms；长时间没有事件时靠它让中间层不要掐断连接。 */
const HEARTBEAT_INTERVAL_MS = 15_000;
/** 请求已进终态但终态事件还没落库时，允许再等这么多轮无新事件的轮询。 */
const TERMINAL_QUIET_POLLS = 2;

/** 事件层的终态类型；与请求状态机的终态（`succeeded`/`failed` 等）是两套值。 */
const TERMINAL_EVENT_TYPES = new Set(["completed", "failed", "cancelled"]);

/**
 * 订阅一条生成请求的事件流。
 *
 * 鉴权与隔离：当前用户；请求不可见（他人的、不存在的）返回 404 `not_found`；
 * 流进行中作用域消失（被删或撤权）时发一条 `error` 事件后关流，不再改 HTTP 状态。
 * 输入：`Last-Event-ID` 头或 query `lastEventId`，非安全整数或负数按 0 处理（等于从头推）。
 * 输出：`text/event-stream`；`ping` 心跳不带 `id`，业务事件带 `id`。
 * 时序：终态事件送出、或终态后连续 `TERMINAL_QUIET_POLLS` 轮无新事件即自行关流。
 */
export async function GET(req: Request, ctx: { params: Promise<{ requestId: string }> }) {
  const { requestId } = await ctx.params;
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { db } = serverContext();
  // 归属校验把「他人的」与「不存在」折叠成同一个 404。
  const access = getGenerationRequestForUser(db, userId, requestId);
  if (!access.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const lastEventIdHeader = req.headers.get("last-event-id");
  // 原生 EventSource 自动重连时会带 Last-Event-ID；自建的有界重连是新建 source，
  // 所以把同一个不透明游标放进 query string。鉴权仍以路由内的归属校验为准。
  const lastEventIdQuery = new URL(req.url).searchParams.get("lastEventId");
  const parsedLastEventId = Number(lastEventIdHeader ?? lastEventIdQuery ?? 0);
  const resumeAfterSeq =
    Number.isSafeInteger(parsedLastEventId) && parsedLastEventId >= 0 ? parsedLastEventId : 0;

  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown, id?: number) => {
        if (closed) return;
        try {
          const idLine = id === undefined ? "" : `id: ${id}\n`;
          controller.enqueue(
            encoder.encode(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          /* 流已关闭，忽略这次入队 */
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        if (pollTimer) clearTimeout(pollTimer);
        try {
          controller.close();
        } catch {
          /* 已经关过了 */
        }
      };

      let lastSeq = resumeAfterSeq;
      let quietTerminalPolls = 0;

      const poll = () => {
        if (closed) return;
        const result = listGenerationEvents(db, userId, requestId, lastSeq, 500);
        if (!result.ok) {
          // 流进行中作用域消失（被删或撤权）：结束这次投影。
          send("error", { code: "not_found" });
          close();
          return;
        }
        for (const event of result.events) {
          send(event.type, eventPayload(event), event.seq);
          lastSeq = Math.max(lastSeq, event.seq);
        }
        const requestState = getGenerationRequestForUser(db, userId, requestId);
        const terminal =
          requestState.ok &&
          ["succeeded", "partially_succeeded", "failed", "cancelled"].includes(
            requestState.request.state,
          );
        const terminalEventSeen =
          result.events.length > 0 &&
          result.events.some((event) => TERMINAL_EVENT_TYPES.has(event.type));
        // 终态事件晚于状态迁移落库是正常的：请求已终态但还没看到终态事件时，先累计「安静轮数」
        // 再关流，免得抢在最后一条事件之前断线；看到终态事件或请求未终态都清零。
        quietTerminalPolls = terminal && !terminalEventSeen ? quietTerminalPolls + 1 : 0;
        if (terminalEventSeen || (terminal && quietTerminalPolls >= TERMINAL_QUIET_POLLS)) {
          close();
          return;
        }
        pollTimer = setTimeout(poll, POLL_INTERVAL_MS);
      };

      heartbeat = setInterval(() => send("ping", { t: Date.now() }), HEARTBEAT_INTERVAL_MS);
      req.signal.addEventListener("abort", close, { once: true });
      poll();
    },
    cancel() {
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (pollTimer) clearTimeout(pollTimer);
    },
  });

  return new Response(stream, {
    headers: {
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream; charset=utf-8",
    },
  });
}

/** 出线载荷：去掉 prompt 与 provider URL，除槽位外不暴露内部 id。 */
function eventPayload(event: GenerationEventRow): Record<string, unknown> {
  const { prompt, promptText, url, resultUrl, ...safePayload } = event.payload;
  return safePayload;
}

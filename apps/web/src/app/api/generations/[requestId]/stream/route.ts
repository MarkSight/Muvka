import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  type GenerationEventRow,
  getGenerationRequestForUser,
  listGenerationEvents,
} from "@/lib/server/dataObjects/generationRequestCommands";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

/**
 * Creation-home request event stream (首页会话式生成与项目选择 C-006/D-025, T029).
 *
 * The append-only `generation_events` table is the recovery truth — this SSE
 * endpoint is only its projection. `Last-Event-ID` resumes strictly after the
 * acknowledged sequence, so reconnects are lossless and duplicate-free.
 * The stream closes itself once the request reaches a terminal state and the
 * final events have been delivered. Cancelling the HTTP request never
 * cancels the underlying generation.
 */

const POLL_INTERVAL_MS = 1_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const TERMINAL_QUIET_POLLS = 2;

const TERMINAL_EVENT_TYPES = new Set(["completed", "failed", "cancelled"]);

export async function GET(req: Request, ctx: { params: Promise<{ requestId: string }> }) {
  const { requestId } = await ctx.params;
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { db } = serverContext();
  // Owner check collapses foreign/missing requests into one 404.
  const access = getGenerationRequestForUser(db, userId, requestId);
  if (!access.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const lastEventIdHeader = req.headers.get("last-event-id");
  // Native EventSource sends Last-Event-ID on automatic reconnect. Our bounded
  // reconnect creates a fresh source, so it carries the same opaque cursor in
  // the query string; the authenticated route remains the source of truth.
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
          /* stream already closed */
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
          /* already closed */
        }
      };

      let lastSeq = resumeAfterSeq;
      let quietTerminalPolls = 0;

      const poll = () => {
        if (closed) return;
        const result = listGenerationEvents(db, userId, requestId, lastSeq, 500);
        if (!result.ok) {
          // Scope vanished mid-stream (revoked/deleted): end the projection.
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

/** Wire-safe event payload: no prompts, no provider URLs, no internal ids beyond slots. */
function eventPayload(event: GenerationEventRow): Record<string, unknown> {
  const { prompt, promptText, url, resultUrl, ...safePayload } = event.payload;
  return safePayload;
}

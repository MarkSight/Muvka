import { generationStream } from "@/lib/server/generationStream";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

/**
 * Project-wide multiplexed SSE feed of in-flight long-text generations. One
 * connection per project covers every panel, canvas node, and task row: on
 * connect it replays a `snapshot` of all active streams (so a client that
 * navigated away and back catches up), then tails registry events
 * (`delta` / `item` / `done` / `error`), each carrying the stream `key`.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          /* stream already closed */
        }
      };
      heartbeat = setInterval(() => send("ping", { t: Date.now() }), 25_000);
      unsubscribe = generationStream.subscribe(projectId, (event) => send("generation", event));
      // Subscribe before taking the synchronous snapshot. JavaScript cannot
      // interleave a producer between these calls, so no event can fall into
      // the old snapshot/subscribe gap.
      send("snapshot", { streams: generationStream.snapshot(projectId) });
      req.signal.addEventListener(
        "abort",
        () => {
          unsubscribe?.();
          if (heartbeat) clearInterval(heartbeat);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        },
        { once: true },
      );
    },
    cancel() {
      unsubscribe?.();
      if (heartbeat) clearInterval(heartbeat);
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

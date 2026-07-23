import { requireProject } from "@/lib/server/guard";
import { subscribeProjectChanges } from "@/lib/server/projectChangeEvents";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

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
          /* stream already closed — heartbeat/subscriber raced the disconnect */
        }
      };
      send("ready", { projectId });
      heartbeat = setInterval(() => send("ping", { t: Date.now() }), 25_000);
      unsubscribe = subscribeProjectChanges((event) => {
        if (event.projectId !== projectId) return;
        send("project_changes", { changes: event.changes });
      });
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

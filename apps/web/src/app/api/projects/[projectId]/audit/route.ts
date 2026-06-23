import { auditOwner } from "@/lib/server/audit/auditOwner";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

/**
 * Read-only audit query.
 *  - `?traceId=…`           → that trace's rollup + full append-only event log.
 *  - `?sessionId=…`         → recent traces for a conversation.
 *  - `?taskId=…`            → traces for a task.
 *  - (none)                 → recent traces for the project.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const traceId = url.searchParams.get("traceId");
  if (traceId) {
    const trace = auditOwner.getTrace(traceId);
    if (!trace || trace.project_id !== projectId) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    return NextResponse.json({ trace, events: auditOwner.getEvents(traceId) });
  }

  const limit = Number(url.searchParams.get("limit") ?? "50");
  const traces = auditOwner.listTraces({
    projectId,
    sessionId: url.searchParams.get("sessionId") ?? undefined,
    taskId: url.searchParams.get("taskId") ?? undefined,
    limit: Number.isFinite(limit) ? limit : 50,
  });
  return NextResponse.json({ traces, dropped: auditOwner.droppedCount() });
}

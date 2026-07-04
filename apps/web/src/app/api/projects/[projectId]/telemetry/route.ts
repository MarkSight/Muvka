import { requireProject } from "@/lib/server/guard";
import { telemetryOwner } from "@/lib/server/telemetry/telemetryOwner";
import { NextResponse } from "next/server";

export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const limit = Number(url.searchParams.get("limit") ?? "50");
  const events = telemetryOwner.listEvents({
    projectId,
    sessionId: url.searchParams.get("sessionId") ?? undefined,
    taskId: url.searchParams.get("taskId") ?? undefined,
    traceId: url.searchParams.get("traceId") ?? undefined,
    limit: Number.isFinite(limit) ? limit : 50,
  });

  return NextResponse.json({
    mode: telemetryOwner.currentMode(),
    dropped: telemetryOwner.droppedCount(),
    events,
  });
}

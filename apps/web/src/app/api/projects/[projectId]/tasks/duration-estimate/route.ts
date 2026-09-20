import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { estimateTaskDuration } from "@/lib/server/taskDurationEstimate";
import { TaskType } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const type = new URL(req.url).searchParams.get("type");
  const parsed = TaskType.safeParse(type);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  return NextResponse.json({ estimate: estimateTaskDuration(db, projectId, parsed.data) });
}

import { serverContext } from "@/lib/server/context";
import {
  CreativeDocumentTarget,
  CreativeDocumentTaskError,
  enqueueCreativeDocumentGeneration,
} from "@/lib/server/creativeDocumentTasks";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  target: CreativeDocumentTarget,
  episodeId: z.string().min(1).optional(),
});

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  try {
    const { db, taskCenter } = serverContext();
    const submission = emptyTaskSubmission();
    addTaskSubmission(
      submission,
      enqueueCreativeDocumentGeneration(db, taskCenter, projectId, parsed.data),
    );
    return NextResponse.json(submission);
  } catch (error) {
    if (error instanceof CreativeDocumentTaskError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}

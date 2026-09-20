import { serverContext } from "@/lib/server/context";
import {
  CreativeDocumentTaskError,
  enqueueClipPlanGeneration,
} from "@/lib/server/creativeDocumentTasks";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { PROMO_CLIP_PLAN_MAX_COUNT, PROMO_CLIP_PLAN_MIN_COUNT } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const GenerateBody = z.object({
  count: z.number().int().min(PROMO_CLIP_PLAN_MIN_COUNT).max(PROMO_CLIP_PLAN_MAX_COUNT),
  hint: z.string().trim().max(2_000).optional(),
});

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = GenerateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  try {
    const result = enqueueClipPlanGeneration(db, taskCenter, projectId, parsed.data);
    return NextResponse.json({ taskId: result.task.id }, { status: 202 });
  } catch (error) {
    if (error instanceof CreativeDocumentTaskError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}

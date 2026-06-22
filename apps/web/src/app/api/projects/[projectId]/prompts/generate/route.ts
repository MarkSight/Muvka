import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  PromptGenerationError,
  enqueueObjectPromptGeneration,
} from "@/lib/server/promptGeneration";
import { GenerateObjectPromptInputSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = GenerateObjectPromptInputSchema.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  try {
    const { db, taskCenter } = serverContext();
    const result = enqueueObjectPromptGeneration(db, taskCenter, projectId, parsed.data);
    return NextResponse.json({
      taskId: result.task.id,
      state: result.task.state,
      reused: result.reused,
    });
  } catch (error) {
    const code = error instanceof PromptGenerationError ? error.code : "prompt_generation_failed";
    const message = error instanceof Error ? error.message : String(error);
    const status =
      code === "prompt_target_not_found"
        ? 404
        : code === "prompt_changed" || code === "prompt_regenerate_confirmation_required"
          ? 409
          : 400;
    return NextResponse.json({ error: code, message }, { status });
  }
}

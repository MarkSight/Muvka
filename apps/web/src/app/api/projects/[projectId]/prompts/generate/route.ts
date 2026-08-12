import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { respondToPromptGeneration } from "@/lib/server/promptGenerationResponse";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { GenerateObjectPromptInputSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = GenerateObjectPromptInputSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { db, taskCenter } = serverContext();
  return respondToPromptGeneration(db, taskCenter, projectId, parsed.data);
}

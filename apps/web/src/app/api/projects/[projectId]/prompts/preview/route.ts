import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { PromptGenerationError, previewObjectPromptBasis } from "@/lib/server/promptGeneration";
import { PromptTargetKind } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * D-025: read-only preview of the deterministic facts a real generation would
 * consume. GET (not POST) because it creates no task and writes nothing —
 * callers can poll it freely before deciding to spend an actual generation.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const params = new URL(req.url).searchParams;
  const kind = PromptTargetKind.safeParse(params.get("kind"));
  const id = params.get("id");
  if (!kind.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: kind.error.flatten() },
      { status: 400 },
    );
  }
  if (!id) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const authoringModel = params.get("authoringModel");
  const translateToRaw = params.get("translateTo");
  const translateTo = translateToRaw === "en" || translateToRaw === "zh" ? translateToRaw : null;

  const { db } = serverContext();
  try {
    const preview = previewObjectPromptBasis(
      db,
      projectId,
      { kind: kind.data, id },
      authoringModel,
      translateTo,
    );
    return NextResponse.json(preview);
  } catch (error) {
    const code = error instanceof PromptGenerationError ? error.code : "prompt_generation_failed";
    const message = error instanceof Error ? error.message : String(error);
    const status = code === "prompt_target_not_found" ? 404 : 400;
    return NextResponse.json({ error: code, message }, { status });
  }
}

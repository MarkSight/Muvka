import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { buildRecordingLlmClient } from "@/lib/server/llm";
import { artManualForProject } from "@/lib/server/styleManual";
import { storyboards } from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; storyboardId: string }> },
) {
  const { projectId, storyboardId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const storyboard = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!storyboard) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const modelName = defaultModelRefForKind(db, projectId, "text");
  const llm = buildRecordingLlmClient(db, projectId, "storyboard_prompt_generation");

  // Get project style manual as reference
  const manual = artManualForProject(db, projectId, "scene", false);

  const promptText = `You are a professional comic storyboard image prompt generator. Generate a detailed, high-quality visual prompt for an image generation model (like Stable Diffusion) describing this specific shot based on its subtitle/dialogue.
Focus on character actions, environment, camera angle, expression, and lighting. Do NOT generate any text, dialogue bubble, labels, or watermarks. Output ONLY the raw prompt text, no intro, no explanation, no markdown blocks.

Subtitle/dialogue for this shot: "${storyboard.subtitle || ""}"

Art style rules to follow:
${manual || "Cinematic anime style, detailed background."}`;

  try {
    const response = await llm.call({
      system: "You are a storyboard visual prompt generator.",
      messages: [{ role: "user", content: promptText }],
      tools: [],
      model: modelName ?? undefined,
      purpose: "asset_prompt",
    });

    const visualPrompt = response.text.trim();
    if (visualPrompt) {
      db.update(storyboards)
        .set({ visualPrompt, updatedAt: now() })
        .where(eq(storyboards.id, storyboardId))
        .run();
      return NextResponse.json({ ok: true, visualPrompt });
    }
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "generation_failed" }, { status: 500 });
  }

  return NextResponse.json({ error: "empty_response" }, { status: 500 });
}

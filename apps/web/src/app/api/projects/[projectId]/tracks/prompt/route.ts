import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { enqueueObjectPromptGeneration } from "@/lib/server/promptGeneration";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { videoTracks } from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  trackIds: z.array(z.string()).min(1),
  model: z.string().nullable().default(null),
});

/**
 * Single or batch video-prompt generation — one task per track. The worker
 * reformats each track's storyboard rows into a model-specific video prompt;
 * it does not call an LLM. Run this before `tracks/generate`.
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db, taskCenter } = serverContext();
  const defaultModel = defaultModelRefForKind(db, projectId, "video");
  const rows = db
    .select({ id: videoTracks.id, order: videoTracks.order, model: videoTracks.model })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, parsed.data.trackIds)))
    .all();

  const submission = emptyTaskSubmission();
  for (const row of rows) {
    const result =
      rows.length === 1
        ? enqueueObjectPromptGeneration(db, taskCenter, projectId, {
            target: { kind: "video_track", id: row.id },
            mode: "regenerate",
            authoringModel: null,
          })
        : taskCenter.createOrReuseActive({
            projectId,
            type: "video_prompt_generation",
            relatedObject: { kind: "video_track", id: row.id },
            model: parsed.data.model ?? row.model ?? defaultModel,
            description: `Generate video prompt for track #${row.order + 1}`,
          });
    if (!result.reused) {
      db.update(videoTracks)
        .set({ state: "queued", failureReason: null, updatedAt: now() })
        .where(eq(videoTracks.id, row.id))
        .run();
    }
    addTaskSubmission(submission, result);
  }

  return NextResponse.json(submission);
}

import { serverContext } from "@/lib/server/context";
import { transitionTrackGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { requireProject } from "@/lib/server/guard";
import {
  PromptGenerationError,
  enqueueObjectPromptGeneration,
} from "@/lib/server/promptGeneration";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { videoTracks } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

// No `model` field: `enqueueObjectPromptGeneration` resolves a video track's
// model from the track row (falling back to the global video default) and
// ignores `authoringModel` for this target kind, so accepting one here would
// advertise a choice the service does not honour.
const Body = z.object({
  trackIds: z.array(z.string()).min(1),
});

/**
 * Single or batch video-prompt generation — one task per track. Every track,
 * batch or single, runs through the standard {@link enqueueObjectPromptGeneration}
 * service so it gets the same dependency closure, fingerprint overwrite
 * protection and enabled-skill checks. A single track failing its closure does
 * not abort the rest of the batch; per-track failures are reported back.
 * Run this before `tracks/generate`.
 */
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

  const { db, taskCenter } = serverContext();
  const rows = db
    .select({ id: videoTracks.id })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, parsed.data.trackIds)))
    .all();

  const submission = emptyTaskSubmission();
  const failures: Array<{ trackId: string; code: string; message: string }> = [];
  for (const row of rows) {
    try {
      const result = enqueueObjectPromptGeneration(db, taskCenter, projectId, {
        target: { kind: "video_track", id: row.id },
        mode: "regenerate",
        authoringModel: null,
      });
      if (!result.reused) {
        transitionTrackGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          row.id,
          "queue",
        );
      }
      addTaskSubmission(submission, result);
    } catch (error) {
      // Per-track isolation: one track's missing/invalid dependency closure must
      // not abort the whole batch (design gap #6).
      const code = error instanceof PromptGenerationError ? error.code : "prompt_generation_failed";
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ trackId: row.id, code, message });
      const current = db
        .select({ state: videoTracks.state })
        .from(videoTracks)
        .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, row.id)))
        .get();
      if (current?.state === "idle" || current?.state === "failed")
        transitionTrackGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          row.id,
          "queue",
        );
      transitionTrackGeneration(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        row.id,
        "fail",
        { failureReason: message },
      );
    }
  }

  return NextResponse.json({ ...submission, failures });
}

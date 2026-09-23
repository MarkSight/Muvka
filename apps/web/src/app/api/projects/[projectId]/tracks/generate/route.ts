import { serverContext } from "@/lib/server/context";
import { admitGenerationConsumer } from "@/lib/server/continuityGenerationConsumers";
import { transitionTrackGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint, resolveProjectTaskBinding } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { storyboards, videoTracks } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  trackIds: z.array(z.string()).min(1),
  model: z.string().nullable().default(null),
  confirmed: z.boolean().optional().default(false),
});

/** Single or batch video generation — one task per track. */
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
  const defaultModel = defaultModelRefForKind(db, projectId, "video");
  const rows = db
    .select({
      id: videoTracks.id,
      order: videoTracks.order,
      model: videoTracks.model,
      scriptEpisodeId: videoTracks.scriptEpisodeId,
      legacyScriptEpisodeId: storyboards.scriptEpisodeId,
    })
    .from(videoTracks)
    .leftJoin(
      storyboards,
      and(
        eq(storyboards.projectId, videoTracks.projectId),
        eq(storyboards.id, videoTracks.storyboardId),
      ),
    )
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, parsed.data.trackIds)))
    .all();

  // Preflight: if any selected track has no model source (request → per-track →
  // global video default), don't queue a doomed task that just spins.
  if (rows.some((row) => !(parsed.data.model ?? row.model ?? defaultModel))) {
    return NextResponse.json({ error: "model_not_configured", kind: "video" }, { status: 409 });
  }

  const submission = emptyTaskSubmission();
  const failures: Array<{
    trackId: string;
    code: string;
    message: string;
    admission?: unknown;
  }> = [];
  assertTaskEntrypoint("video_generation", "page_route");
  // Batch-invariant: every selected track resolves the same node. Resolving it
  // per row would repeat two scenario reads and one audit event per track.
  const workflowBinding = resolveProjectTaskBinding(db, projectId, {
    type: "video_generation",
    relatedObjectKind: "video_track",
    providerKind: "video",
  });
  const admitted = new Set<string>();
  for (const row of rows) {
    const admission = admitGenerationConsumer(db, {
      projectId,
      target: { kind: "video_track", videoTrackId: row.id },
      episodeId: row.scriptEpisodeId ?? row.legacyScriptEpisodeId,
      confirmed: parsed.data.confirmed,
      actor: parsed.data.confirmed ? project.userId : undefined,
      reason: parsed.data.confirmed ? "Confirmed from the video generation form." : undefined,
    });
    if (!admission.ok) {
      failures.push({ trackId: row.id, code: admission.code, message: admission.message });
      continue;
    }
    if (admission.value.decision !== "ready") {
      const code = admission.value.errorCode ?? "continuity_unavailable";
      failures.push({
        trackId: row.id,
        code,
        message: code,
        admission: admission.value,
      });
      continue;
    }
    admitted.add(row.id);
  }

  // A multi-track request is admitted as one unit. Avoid queuing the first
  // tracks if a later target in the same request is refused.
  if (failures.length > 0) return NextResponse.json({ ...submission, failures });

  for (const row of rows) {
    if (!admitted.has(row.id)) continue;

    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "video_generation",
      relatedObject: { kind: "video_track", id: row.id },
      model: parsed.data.model ?? row.model ?? defaultModel,
      description: `Generate video for track #${row.order + 1}`,
      payload: {
        desc: { key: "track_video", params: { order: row.order + 1 } },
        ...workflowBinding,
      },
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
  }

  return NextResponse.json({ ...submission, failures });
}

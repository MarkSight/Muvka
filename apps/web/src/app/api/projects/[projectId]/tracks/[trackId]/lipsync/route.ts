import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint, resolveProjectTaskBinding } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets, videoCandidates, videoTracks } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  audioAssetId: z.string().min(1),
  expectedSelectedCandidateId: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
});

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; trackId: string }> },
) {
  const { projectId, trackId } = await ctx.params;
  if (!(await requireProject(projectId)))
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db, taskCenter } = serverContext();
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (
    parsed.data.expectedSelectedCandidateId !== undefined &&
    parsed.data.expectedSelectedCandidateId !== track.selectedCandidateId
  )
    return NextResponse.json({ error: "stale_selection" }, { status: 400 });
  const audio = db
    .select({ id: assets.id })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, parsed.data.audioAssetId),
        eq(assets.type, "audio"),
      ),
    )
    .get();
  if (!audio) return NextResponse.json({ error: "invalid_relation" }, { status: 400 });
  const model = parsed.data.model ?? track.model ?? defaultModelRefForKind(db, projectId, "video");
  if (!model)
    return NextResponse.json({ error: "model_not_configured", kind: "video" }, { status: 409 });
  assertTaskEntrypoint("video_lipsync", "page_route");
  const payload = {
    audioAssetId: audio.id,
    expectedSelectedCandidateId: track.selectedCandidateId,
    ...resolveProjectTaskBinding(db, projectId, {
      type: "video_lipsync",
      relatedObjectKind: "video_track",
      providerKind: "video",
    }),
  };
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "video_lipsync",
    relatedObject: { kind: "video_track", id: trackId },
    model,
    description: `Lip sync video for track ${track.order + 1}`,
    payload,
  });
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return NextResponse.json(submission);
}

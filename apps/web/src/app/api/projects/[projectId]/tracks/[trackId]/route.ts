import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { deleteVideoTrackRows, hasPatchChanges } from "@/lib/server/mediaMutations";
import { videoCandidates, videoTracks } from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; trackId: string }> };

const PatchBody = z.object({
  prompt: z.string().optional(),
  durationSec: z.number().positive().optional(),
  model: z.string().nullable().optional(),
  selectedCandidateId: z.string().nullable().optional(),
  order: z.number().int().nonnegative().optional(),
});

export async function PATCH(req: Request, ctx: Params) {
  const { projectId, trackId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const current = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.id, trackId), eq(videoTracks.projectId, projectId)))
    .get();
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (parsed.data.selectedCandidateId) {
    const candidate = db
      .select({ id: videoCandidates.id })
      .from(videoCandidates)
      .where(
        and(
          eq(videoCandidates.id, parsed.data.selectedCandidateId),
          eq(videoCandidates.trackId, trackId),
          eq(videoCandidates.projectId, projectId),
        ),
      )
      .get();
    if (!candidate) return NextResponse.json({ error: "candidate_not_found" }, { status: 404 });
  }
  if (hasPatchChanges(current, parsed.data)) {
    db.update(videoTracks)
      .set({ ...parsed.data, updatedAt: now() })
      .where(and(eq(videoTracks.id, trackId), eq(videoTracks.projectId, projectId)))
      .run();
  }
  const updated = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.id, trackId), eq(videoTracks.projectId, projectId)))
    .get();
  return NextResponse.json({ track: updated ?? null });
}

export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, trackId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const count = deleteVideoTrackRows(db, projectId, [trackId], taskCenter);
  return NextResponse.json({ ok: true, count });
}

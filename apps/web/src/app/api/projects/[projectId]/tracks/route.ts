import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Video tracks, optionally scoped to one script episode via
 * ?scriptEpisodeId=…. Candidates, storyboard membership, and media
 * references for the returned tracks ride along.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const scriptEpisodeId = new URL(req.url).searchParams.get("scriptEpisodeId");

  const { db } = serverContext();
  const tracks = db
    .select()
    .from(videoTracks)
    .where(
      scriptEpisodeId
        ? and(
            eq(videoTracks.projectId, projectId),
            eq(videoTracks.scriptEpisodeId, scriptEpisodeId),
          )
        : eq(videoTracks.projectId, projectId),
    )
    .orderBy(asc(videoTracks.order))
    .all();
  const trackIds = tracks.map((t) => t.id);

  const candidates =
    trackIds.length > 0
      ? db.select().from(videoCandidates).where(inArray(videoCandidates.trackId, trackIds)).all()
      : [];
  const trackStoryboards =
    trackIds.length > 0
      ? db
          .select()
          .from(videoTrackStoryboards)
          .where(inArray(videoTrackStoryboards.videoTrackId, trackIds))
          .orderBy(asc(videoTrackStoryboards.order))
          .all()
      : [];
  const trackReferences =
    trackIds.length > 0
      ? db
          .select()
          .from(videoTrackReferences)
          .where(inArray(videoTrackReferences.videoTrackId, trackIds))
          .orderBy(asc(videoTrackReferences.order))
          .all()
      : [];

  return NextResponse.json({ tracks, candidates, trackStoryboards, trackReferences });
}

import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Video tracks, optionally scoped to one script episode via
 * ?scriptEpisodeId=…. Candidates, storyboard membership, and media
 * references for the returned tracks ride along.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const url = new URL(req.url);
  const scriptEpisodeId = url.searchParams.get("scriptEpisodeId");
  const summary = url.searchParams.get("view") === "summary";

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

  const candidates = summary
    ? []
    : trackIds.length > 0
      ? db.select().from(videoCandidates).where(inArray(videoCandidates.trackId, trackIds)).all()
      : [];
  const trackStoryboards = summary
    ? []
    : trackIds.length > 0
      ? db
          .select()
          .from(videoTrackStoryboards)
          .where(inArray(videoTrackStoryboards.videoTrackId, trackIds))
          .orderBy(asc(videoTrackStoryboards.order))
          .all()
      : [];
  const trackReferences = summary
    ? []
    : trackIds.length > 0
      ? db
          .select()
          .from(videoTrackReferences)
          .where(inArray(videoTrackReferences.videoTrackId, trackIds))
          .orderBy(asc(videoTrackReferences.order))
          .all()
      : [];

  return NextResponse.json({ tracks, candidates, trackStoryboards, trackReferences });
}

const PostBody = z.object({
  scriptEpisodeId: z.string(),
});

/**
 * Build video tracks for an episode from its storyboards — one track per
 * storyboard row (each storyboard is one shot → one video clip). Idempotent:
 * storyboards already linked to a track are skipped, so re-running only picks
 * up newly added storyboards. New tracks append after the existing ones.
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PostBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { scriptEpisodeId } = parsed.data;

  const { db } = serverContext();
  const rows = db
    .select()
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, scriptEpisodeId)),
    )
    .orderBy(asc(storyboards.order))
    .all();
  if (rows.length === 0) return NextResponse.json({ trackIds: [] });

  // Existing tracks for this episode, and the storyboards already bound to one.
  const existingTracks = db
    .select({ id: videoTracks.id, order: videoTracks.order })
    .from(videoTracks)
    .where(
      and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, scriptEpisodeId)),
    )
    .all();
  const trackedStoryboardIds =
    existingTracks.length > 0
      ? new Set(
          db
            .select({ storyboardId: videoTrackStoryboards.storyboardId })
            .from(videoTrackStoryboards)
            .where(
              inArray(
                videoTrackStoryboards.videoTrackId,
                existingTracks.map((t) => t.id),
              ),
            )
            .all()
            .map((m) => m.storyboardId),
        )
      : new Set<string>();

  let order = existingTracks.reduce((max, t) => Math.max(max, t.order + 1), 0);
  const timestamp = now();
  const trackIds: string[] = [];
  for (const row of rows) {
    if (trackedStoryboardIds.has(row.id)) continue;
    const trackId = newId("trk");
    db.insert(videoTracks)
      .values({
        id: trackId,
        projectId,
        scriptEpisodeId,
        order: order++,
        storyboardId: row.id,
        durationSec: row.durationSec > 0 ? row.durationSec : 5,
        storyboardImagePath: row.imagePath,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: newId("vts"),
        projectId,
        videoTrackId: trackId,
        storyboardId: row.id,
        order: 0,
      })
      .onConflictDoNothing()
      .run();
    trackIds.push(trackId);
  }

  return NextResponse.json({ trackIds });
}

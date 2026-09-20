import { serverContext } from "@/lib/server/context";
import { readProjectDeliveryQuality } from "@/lib/server/deliveryQualityReadModel";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { buildEpisodeTracks } from "@/lib/server/trackBuild";
import {
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId } from "@markartland/shared";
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
  const deliveryQuality = readProjectDeliveryQuality(db, {
    projectId,
    actor: "user",
    source: "api",
    operationId: newId("op"),
  });
  if (!deliveryQuality.ok) {
    return NextResponse.json(
      { error: deliveryQuality.code },
      { status: deliveryQuality.code === "not_found" ? 404 : 400 },
    );
  }
  // Keep tracks in sync with storyboards without a manual build step: when
  // scoped to an episode, reconcile any storyboards that don't yet have a
  // track before reading. Idempotent and cheap once everything is built.
  if (scriptEpisodeId) buildEpisodeTracks(db, projectId, scriptEpisodeId);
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

  // The source storyboard's last-updated time, so the panel can flag an
  // already-generated video as stale when its first-frame image was repainted
  // after the take was produced.
  const storyboardIds = [...new Set(tracks.map((t) => t.storyboardId).filter(Boolean))] as string[];
  const storyboardUpdatedAt =
    !summary && storyboardIds.length > 0
      ? new Map(
          db
            .select({ id: storyboards.id, updatedAt: storyboards.updatedAt })
            .from(storyboards)
            .where(inArray(storyboards.id, storyboardIds))
            .all()
            .map((row) => [row.id, row.updatedAt]),
        )
      : new Map<string, number>();
  const storyboardVideoDesc =
    !summary && storyboardIds.length > 0
      ? new Map(
          db
            .select({ id: storyboards.id, videoDesc: storyboards.videoDesc })
            .from(storyboards)
            .where(inArray(storyboards.id, storyboardIds))
            .all()
            .map((row) => [row.id, row.videoDesc]),
        )
      : new Map<string, Record<string, unknown>>();
  // D-010: the row's spatial blocking rides along so the production panel can
  // open the editor without a second round trip.
  const storyboardBlocking =
    !summary && storyboardIds.length > 0
      ? new Map(
          db
            .select({ id: storyboards.id, blocking: storyboards.blocking })
            .from(storyboards)
            .where(inArray(storyboards.id, storyboardIds))
            .all()
            .map((row) => [row.id, row.blocking]),
        )
      : new Map<string, Record<string, unknown>>();
  const tracksWithSource = tracks.map((track) => ({
    ...track,
    storyboardUpdatedAt: track.storyboardId
      ? (storyboardUpdatedAt.get(track.storyboardId) ?? null)
      : null,
    storyboardVideoDesc: track.storyboardId
      ? (storyboardVideoDesc.get(track.storyboardId) ?? {})
      : {},
    storyboardBlocking: track.storyboardId
      ? (storyboardBlocking.get(track.storyboardId) ?? {})
      : {},
  }));

  return NextResponse.json({
    tracks: tracksWithSource,
    candidates,
    trackStoryboards,
    trackReferences,
    deliveryQuality: deliveryQuality.value,
  });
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

  const parsed = PostBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { scriptEpisodeId } = parsed.data;

  const { db } = serverContext();
  const trackIds = buildEpisodeTracks(db, projectId, scriptEpisodeId);
  return NextResponse.json({ trackIds });
}

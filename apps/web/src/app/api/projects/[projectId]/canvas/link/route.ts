import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { storyboardAssets, storyboards, videoTrackStoryboards, videoTracks } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Association edges from the canvas: a storyboard→asset link or a
 * track→storyboard link. POST creates and DELETE removes the same join rows
 * the production pipeline uses, so the relationship is real (not canvas-only).
 */
const Body = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("storyboard_asset"),
    storyboardId: z.string(),
    assetId: z.string(),
    assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
  }),
  z.object({
    type: z.literal("track_storyboard"),
    videoTrackId: z.string(),
    storyboardId: z.string(),
  }),
]);

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const data = parsed.data;

  if (data.type === "storyboard_asset") {
    const board = db.select().from(storyboards).where(eq(storyboards.id, data.storyboardId)).get();
    if (!board || board.projectId !== projectId) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    const existing = db
      .select()
      .from(storyboardAssets)
      .where(eq(storyboardAssets.storyboardId, data.storyboardId))
      .all();
    db.insert(storyboardAssets)
      .values({
        id: newId("sba"),
        projectId,
        storyboardId: data.storyboardId,
        assetId: data.assetId,
        assetKind: data.assetKind,
        order: existing.length,
      })
      .onConflictDoNothing()
      .run();
    if (!board.relatedAssetIds.includes(data.assetId)) {
      db.update(storyboards)
        .set({ relatedAssetIds: [...board.relatedAssetIds, data.assetId] })
        .where(eq(storyboards.id, data.storyboardId))
        .run();
    }
    return NextResponse.json({ ok: true });
  }

  const track = db.select().from(videoTracks).where(eq(videoTracks.id, data.videoTrackId)).get();
  if (!track || track.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const existing = db
    .select()
    .from(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, data.videoTrackId))
    .all();
  db.insert(videoTrackStoryboards)
    .values({
      id: newId("vts"),
      projectId,
      videoTrackId: data.videoTrackId,
      storyboardId: data.storyboardId,
      order: existing.length,
    })
    .onConflictDoNothing()
    .run();
  if (!track.storyboardId) {
    db.update(videoTracks)
      .set({ storyboardId: data.storyboardId })
      .where(eq(videoTracks.id, data.videoTrackId))
      .run();
  }
  return NextResponse.json({ ok: true });
}

/** Remove an association edge — the inverse of POST. */
export async function DELETE(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const data = parsed.data;

  if (data.type === "storyboard_asset") {
    const board = db.select().from(storyboards).where(eq(storyboards.id, data.storyboardId)).get();
    if (!board || board.projectId !== projectId) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    db.delete(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.storyboardId, data.storyboardId),
          eq(storyboardAssets.assetId, data.assetId),
          eq(storyboardAssets.assetKind, data.assetKind),
        ),
      )
      .run();
    if (board.relatedAssetIds.includes(data.assetId)) {
      db.update(storyboards)
        .set({ relatedAssetIds: board.relatedAssetIds.filter((id) => id !== data.assetId) })
        .where(eq(storyboards.id, data.storyboardId))
        .run();
    }
    return NextResponse.json({ ok: true });
  }

  const track = db.select().from(videoTracks).where(eq(videoTracks.id, data.videoTrackId)).get();
  if (!track || track.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  db.delete(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.videoTrackId, data.videoTrackId),
        eq(videoTrackStoryboards.storyboardId, data.storyboardId),
      ),
    )
    .run();
  // Keep the legacy single-storyboard pointer consistent with the remaining members.
  if (track.storyboardId === data.storyboardId) {
    const next = db
      .select({ storyboardId: videoTrackStoryboards.storyboardId })
      .from(videoTrackStoryboards)
      .where(eq(videoTrackStoryboards.videoTrackId, data.videoTrackId))
      .orderBy(asc(videoTrackStoryboards.order))
      .get();
    db.update(videoTracks)
      .set({ storyboardId: next?.storyboardId ?? null })
      .where(eq(videoTracks.id, data.videoTrackId))
      .run();
  }
  return NextResponse.json({ ok: true });
}

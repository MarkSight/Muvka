import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  assets,
  derivedAssets,
  storyboardAssets,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Create an association edge from the canvas: a storyboard→asset link or a
 * track→storyboard link. Writes the same join rows the production pipeline
 * uses, so the relationship is real (not canvas-only).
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

const DeleteBody = z.discriminatedUnion("type", [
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

const PatchBody = z.object({
  type: z.literal("storyboard_asset_order"),
  storyboardId: z.string(),
  refs: z.array(
    z.object({
      assetId: z.string(),
      assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
    }),
  ),
});

function hasAsset(db: ReturnType<typeof serverContext>["db"], projectId: string, assetId: string) {
  return Boolean(
    db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get(),
  );
}

function hasDerivedAsset(
  db: ReturnType<typeof serverContext>["db"],
  projectId: string,
  assetId: string,
) {
  return Boolean(
    db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, assetId)))
      .get(),
  );
}

function hasReferencedAsset(
  db: ReturnType<typeof serverContext>["db"],
  projectId: string,
  assetId: string,
  assetKind: "asset" | "derived_asset",
) {
  return assetKind === "derived_asset"
    ? hasDerivedAsset(db, projectId, assetId)
    : hasAsset(db, projectId, assetId);
}

function syncRelatedAssetIds(
  db: ReturnType<typeof serverContext>["db"],
  storyboardId: string,
): void {
  const refs = db
    .select({ assetId: storyboardAssets.assetId })
    .from(storyboardAssets)
    .where(eq(storyboardAssets.storyboardId, storyboardId))
    .orderBy(storyboardAssets.order)
    .all();
  db.update(storyboards)
    .set({ relatedAssetIds: refs.map((ref) => ref.assetId) })
    .where(eq(storyboards.id, storyboardId))
    .run();
}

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
    if (!hasReferencedAsset(db, projectId, data.assetId, data.assetKind)) {
      return NextResponse.json({ error: "invalid_asset" }, { status: 400 });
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
    syncRelatedAssetIds(db, data.storyboardId);
    return NextResponse.json({ ok: true });
  }

  const track = db.select().from(videoTracks).where(eq(videoTracks.id, data.videoTrackId)).get();
  if (!track || track.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const board = db.select().from(storyboards).where(eq(storyboards.id, data.storyboardId)).get();
  if (!board || board.projectId !== projectId) {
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

export async function DELETE(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = DeleteBody.safeParse(await req.json());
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
    const remaining = db
      .select()
      .from(storyboardAssets)
      .where(eq(storyboardAssets.storyboardId, data.storyboardId))
      .orderBy(storyboardAssets.order)
      .all();
    for (const [order, ref] of remaining.entries()) {
      db.update(storyboardAssets).set({ order }).where(eq(storyboardAssets.id, ref.id)).run();
    }
    syncRelatedAssetIds(db, data.storyboardId);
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
  const remaining = db
    .select()
    .from(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, data.videoTrackId))
    .orderBy(videoTrackStoryboards.order)
    .all();
  for (const [order, link] of remaining.entries()) {
    db.update(videoTrackStoryboards)
      .set({ order })
      .where(eq(videoTrackStoryboards.id, link.id))
      .run();
  }
  db.update(videoTracks)
    .set({ storyboardId: remaining[0]?.storyboardId ?? null })
    .where(eq(videoTracks.id, data.videoTrackId))
    .run();
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const data = parsed.data;
  const board = db.select().from(storyboards).where(eq(storyboards.id, data.storyboardId)).get();
  if (!board || board.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  for (const ref of data.refs) {
    if (!hasReferencedAsset(db, projectId, ref.assetId, ref.assetKind)) {
      return NextResponse.json({ error: "invalid_asset" }, { status: 400 });
    }
  }
  db.delete(storyboardAssets).where(eq(storyboardAssets.storyboardId, data.storyboardId)).run();
  for (const [order, ref] of data.refs.entries()) {
    db.insert(storyboardAssets)
      .values({
        id: newId("sba"),
        projectId,
        storyboardId: data.storyboardId,
        assetId: ref.assetId,
        assetKind: ref.assetKind,
        order,
      })
      .onConflictDoNothing()
      .run();
  }
  syncRelatedAssetIds(db, data.storyboardId);
  return NextResponse.json({ ok: true });
}

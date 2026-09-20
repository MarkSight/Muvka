import { serverContext } from "@/lib/server/context";
import {
  linkStoryboardAsset,
  replaceStoryboardAssetRefs,
  unlinkStoryboardAsset,
} from "@/lib/server/dataObjects/storyboardCommands";
import { replaceTrackStoryboards } from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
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
  const { db } = serverContext();
  const data = parsed.data;

  if (data.type === "storyboard_asset") {
    const result = linkStoryboardAsset(
      db,
      { projectId, actor: "user", source: "canvas", operationId: newId("op") },
      data.storyboardId,
      { assetId: data.assetId, assetKind: data.assetKind },
    );
    if (!result.ok)
      return NextResponse.json(
        { error: result.code },
        { status: result.code === "not_found" ? 404 : 400 },
      );
    return NextResponse.json({ ok: true });
  }

  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, data.videoTrackId)))
    .get();
  if (!track) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const board = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, data.storyboardId)))
    .get();
  if (!board) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const currentIds = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, data.videoTrackId))
    .orderBy(videoTrackStoryboards.order)
    .all()
    .map((row) => row.storyboardId);
  const result = replaceTrackStoryboards(
    db,
    { projectId, actor: "user", source: "canvas", operationId: newId("op") },
    data.videoTrackId,
    [...currentIds, data.storyboardId],
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = DeleteBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const data = parsed.data;

  if (data.type === "storyboard_asset") {
    const result = unlinkStoryboardAsset(
      db,
      { projectId, actor: "user", source: "canvas", operationId: newId("op") },
      data.storyboardId,
      { assetId: data.assetId, assetKind: data.assetKind },
    );
    if (!result.ok)
      return NextResponse.json(
        { error: result.code },
        { status: result.code === "not_found" ? 404 : 400 },
      );
    return NextResponse.json({ ok: true });
  }

  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, data.videoTrackId)))
    .get();
  if (!track) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const remaining = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, data.videoTrackId))
    .orderBy(videoTrackStoryboards.order)
    .all()
    .map((row) => row.storyboardId)
    .filter((id) => id !== data.storyboardId);
  const result = replaceTrackStoryboards(
    db,
    { projectId, actor: "user", source: "canvas", operationId: newId("op") },
    data.videoTrackId,
    remaining,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ ok: true });
}

export async function PATCH(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db } = serverContext();
  const data = parsed.data;
  const result = replaceStoryboardAssetRefs(
    db,
    { projectId, actor: "user", source: "canvas", operationId: newId("op") },
    data.storyboardId,
    data.refs,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ ok: true });
}

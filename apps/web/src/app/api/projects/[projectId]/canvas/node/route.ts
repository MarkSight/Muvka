import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  assets,
  derivedAssets,
  scriptEpisodeAssets,
  storyboardAssets,
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Delete a canvas node and everything that only makes sense with it. The canvas
 * is a live view over real tables, so a delete here removes the underlying row
 * plus its join edges (it does not orphan storyboard/track references). Asset
 * deletion also removes its derived assets.
 */
const Body = z.object({
  kind: z.enum(["asset", "derived", "storyboard", "track"]),
  id: z.string(),
});

export async function DELETE(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db } = serverContext();
  const { kind, id } = parsed.data;

  switch (kind) {
    case "asset": {
      // Derived assets of this base, plus every edge that referenced either.
      const derived = db
        .select({ id: derivedAssets.id })
        .from(derivedAssets)
        .where(and(eq(derivedAssets.baseAssetId, id), eq(derivedAssets.projectId, projectId)))
        .all();
      const refIds = [id, ...derived.map((d) => d.id)];
      for (const refId of refIds) {
        db.delete(storyboardAssets)
          .where(
            and(eq(storyboardAssets.assetId, refId), eq(storyboardAssets.projectId, projectId)),
          )
          .run();
        db.delete(scriptEpisodeAssets)
          .where(
            and(
              eq(scriptEpisodeAssets.assetId, refId),
              eq(scriptEpisodeAssets.projectId, projectId),
            ),
          )
          .run();
        db.delete(videoTrackReferences)
          .where(
            and(
              eq(videoTrackReferences.sourceId, refId),
              eq(videoTrackReferences.projectId, projectId),
            ),
          )
          .run();
      }
      db.delete(derivedAssets)
        .where(and(eq(derivedAssets.baseAssetId, id), eq(derivedAssets.projectId, projectId)))
        .run();
      db.delete(assets)
        .where(and(eq(assets.id, id), eq(assets.projectId, projectId)))
        .run();
      return NextResponse.json({ ok: true });
    }
    case "derived": {
      db.delete(storyboardAssets)
        .where(and(eq(storyboardAssets.assetId, id), eq(storyboardAssets.projectId, projectId)))
        .run();
      db.delete(scriptEpisodeAssets)
        .where(
          and(eq(scriptEpisodeAssets.assetId, id), eq(scriptEpisodeAssets.projectId, projectId)),
        )
        .run();
      db.delete(videoTrackReferences)
        .where(
          and(eq(videoTrackReferences.sourceId, id), eq(videoTrackReferences.projectId, projectId)),
        )
        .run();
      db.delete(derivedAssets)
        .where(and(eq(derivedAssets.id, id), eq(derivedAssets.projectId, projectId)))
        .run();
      return NextResponse.json({ ok: true });
    }
    case "storyboard": {
      db.delete(storyboardAssets)
        .where(
          and(eq(storyboardAssets.storyboardId, id), eq(storyboardAssets.projectId, projectId)),
        )
        .run();
      db.delete(videoTrackStoryboards)
        .where(
          and(
            eq(videoTrackStoryboards.storyboardId, id),
            eq(videoTrackStoryboards.projectId, projectId),
          ),
        )
        .run();
      db.delete(videoTrackReferences)
        .where(
          and(eq(videoTrackReferences.sourceId, id), eq(videoTrackReferences.projectId, projectId)),
        )
        .run();
      db.delete(storyboards)
        .where(and(eq(storyboards.id, id), eq(storyboards.projectId, projectId)))
        .run();
      return NextResponse.json({ ok: true });
    }
    case "track": {
      db.delete(videoCandidates)
        .where(and(eq(videoCandidates.trackId, id), eq(videoCandidates.projectId, projectId)))
        .run();
      db.delete(videoTrackStoryboards)
        .where(
          and(
            eq(videoTrackStoryboards.videoTrackId, id),
            eq(videoTrackStoryboards.projectId, projectId),
          ),
        )
        .run();
      db.delete(videoTrackReferences)
        .where(
          and(
            eq(videoTrackReferences.videoTrackId, id),
            eq(videoTrackReferences.projectId, projectId),
          ),
        )
        .run();
      db.delete(videoTracks)
        .where(and(eq(videoTracks.id, id), eq(videoTracks.projectId, projectId)))
        .run();
      return NextResponse.json({ ok: true });
    }
  }
}

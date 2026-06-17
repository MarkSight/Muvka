import { reconcileProjectAssets } from "@/lib/server/assetReconcile";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { ensureMediaCandidatesBackfilled } from "@/lib/server/mediaCandidates";
import { scheduleMaintenance } from "@/lib/server/routeMaintenance";
import {
  assets,
  derivedAssets,
  mediaCandidates,
  scriptEpisodeAssets,
  scriptEpisodes,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Project asset library. With ?scriptEpisodeId=… the result is narrowed to
 * the assets used by that script episode (via the script_episode_assets
 * join); derived assets of those base assets ride along.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const scriptEpisodeId = new URL(req.url).searchParams.get("scriptEpisodeId");
  const summary = new URL(req.url).searchParams.get("view") === "summary";

  const { db } = serverContext();
  // Self-heal and legacy candidate backfill are maintenance work. Keep the GET
  // path fast; the next poll sees any repairs the background pass made.
  scheduleMaintenance(`assets:reconcile:${projectId}`, () => reconcileProjectAssets(db, projectId));
  scheduleMaintenance("media-candidate-backfill", () => ensureMediaCandidatesBackfilled(db), {
    ttlMs: 5 * 60_000,
  });
  if (!scriptEpisodeId) {
    const baseAssets = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
    const derived = db
      .select()
      .from(derivedAssets)
      .where(eq(derivedAssets.projectId, projectId))
      .all();
    const candidates = summary
      ? []
      : db
          .select()
          .from(mediaCandidates)
          .where(eq(mediaCandidates.projectId, projectId))
          .all();
    return NextResponse.json({
      assets: baseAssets,
      derivedAssets: derived,
      links: [],
      mediaCandidates: candidates,
    });
  }

  const links = db
    .select()
    .from(scriptEpisodeAssets)
    .where(eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId))
    .all();
  const baseIds = links.filter((l) => l.assetKind === "asset").map((l) => l.assetId);
  const derivedIds = links.filter((l) => l.assetKind === "derived_asset").map((l) => l.assetId);

  const baseAssets =
    baseIds.length > 0
      ? db
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, baseIds)))
          .all()
      : [];
  // Episode-linked derived assets plus derivations of the episode's base assets.
  const derived = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()
    .filter((d) => derivedIds.includes(d.id) || baseIds.includes(d.baseAssetId));
  const targetIds = [...baseAssets.map((asset) => asset.id), ...derived.map((asset) => asset.id)];
  const candidates =
    targetIds.length > 0
      ? db
          .select()
          .from(mediaCandidates)
          .where(
            and(
              eq(mediaCandidates.projectId, projectId),
              inArray(mediaCandidates.targetId, targetIds),
            ),
          )
          .all()
      : [];

  return NextResponse.json({
    assets: baseAssets,
    derivedAssets: derived,
    links,
    mediaCandidates: candidates,
  });
}

const CreateBody = z.object({
  type: z.enum(["character", "scene", "prop", "clip", "audio"]),
  name: z.string().min(1),
  description: z.string().default(""),
  prompt: z.string().default(""),
  /** Optional: link the new asset to this script episode (used by the canvas). */
  scriptEpisodeId: z.string().optional(),
});

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = CreateBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const timestamp = now();
  const { scriptEpisodeId, ...fields } = parsed.data;
  const asset = {
    id: newId("ast"),
    projectId,
    ...fields,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(assets).values(asset).run();

  if (scriptEpisodeId) {
    const episode = db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
      .get();
    if (episode) {
      db.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId,
          assetId: asset.id,
          assetKind: "asset",
          createdAt: timestamp,
        })
        .onConflictDoNothing()
        .run();
    }
  }
  return NextResponse.json({ asset });
}

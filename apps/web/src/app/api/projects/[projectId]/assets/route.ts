import { serverContext } from "@/lib/server/context";
import { createAsset, linkEpisodeAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  assets,
  derivedAssets,
  mediaCandidates,
  scriptEpisodeAssets,
  scriptEpisodes,
} from "@markartland/db";
import { newId } from "@markartland/shared";
import { AssetType } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Project asset library. With ?scriptEpisodeId=… the result is narrowed to
 * the assets used by that script episode (via the script_episode_assets
 * join); derived assets of those base assets ride along.
 *
 * With `&projectLibrary=1` the episode scope becomes the project-library
 * union: explicit mounts ∪ assets with projectDefaultVisible=true. The
 * `links` array still carries only the explicit mount rows so callers can
 * split the union into "used in this episode" vs "project library" groups.
 * Omitted → previous exact-mount behavior (EpisodeAssetsPanel unchanged).
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const search = new URL(req.url).searchParams;
  const scriptEpisodeId = search.get("scriptEpisodeId");
  const projectLibrary = search.get("projectLibrary") === "1";
  const summary = search.get("view") === "summary";

  const { db } = serverContext();
  if (!scriptEpisodeId) {
    const baseAssets = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
    const derived = db
      .select()
      .from(derivedAssets)
      .where(eq(derivedAssets.projectId, projectId))
      .all();
    const candidates = summary
      ? []
      : db.select().from(mediaCandidates).where(eq(mediaCandidates.projectId, projectId)).all();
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
    .where(
      and(
        eq(scriptEpisodeAssets.projectId, projectId),
        eq(scriptEpisodeAssets.scriptEpisodeId, scriptEpisodeId),
      ),
    )
    .all();
  const explicitBaseIds = links.filter((l) => l.assetKind === "asset").map((l) => l.assetId);
  const explicitDerivedIds = links
    .filter((l) => l.assetKind === "derived_asset")
    .map((l) => l.assetId);

  const baseIds = projectLibrary
    ? [
        ...new Set([
          ...explicitBaseIds,
          ...db
            .select({ id: assets.id })
            .from(assets)
            .where(and(eq(assets.projectId, projectId), eq(assets.projectDefaultVisible, true)))
            .all()
            .map((row) => row.id),
        ]),
      ]
    : explicitBaseIds;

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
    .filter((d) => explicitDerivedIds.includes(d.id) || baseIds.includes(d.baseAssetId));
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
  type: AssetType,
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

  const parsed = CreateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const { scriptEpisodeId, ...fields } = parsed.data;
  const created = createAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    fields,
  );
  if (!created.ok) return NextResponse.json({ error: created.code }, { status: 400 });
  const asset = created.value;

  if (scriptEpisodeId) {
    const episode = db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
      .get();
    if (episode) {
      linkEpisodeAsset(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        { scriptEpisodeId, assetId: asset.id, assetKind: "asset" },
      );
    }
  }
  return NextResponse.json({ asset });
}

import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { ensureMediaCandidatesBackfilled } from "@/lib/server/mediaCandidates";
import { scheduleMaintenance } from "@/lib/server/routeMaintenance";
import { ensureStoryboardRowsRepaired } from "@/lib/server/storyboardsMaintenance";
import { buildEpisodeTracks } from "@/lib/server/trackBuild";
import { mediaCandidates, scriptEpisodes, storyboardAssets, storyboards } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Storyboard rows, optionally scoped to one script episode via
 * ?scriptEpisodeId=…. Each row's ordered asset references ride along.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const url = new URL(req.url);
  const scriptEpisodeId = url.searchParams.get("scriptEpisodeId");
  const summary = url.searchParams.get("view") === "summary";

  const { db } = serverContext();
  scheduleMaintenance("storyboard-row-repair", () => ensureStoryboardRowsRepaired(db), {
    ttlMs: 5 * 60_000,
  });
  scheduleMaintenance("media-candidate-backfill", () => ensureMediaCandidatesBackfilled(db), {
    ttlMs: 5 * 60_000,
  });
  const rows = db
    .select()
    .from(storyboards)
    .where(
      scriptEpisodeId
        ? and(
            eq(storyboards.projectId, projectId),
            eq(storyboards.scriptEpisodeId, scriptEpisodeId),
          )
        : eq(storyboards.projectId, projectId),
    )
    .orderBy(asc(storyboards.episode), asc(storyboards.sceneNo), asc(storyboards.order))
    .all();

  const assetLinks = summary
    ? []
    : rows.length > 0
      ? db
          .select()
          .from(storyboardAssets)
          .where(
            inArray(
              storyboardAssets.storyboardId,
              rows.map((r) => r.id),
            ),
          )
          .orderBy(asc(storyboardAssets.order))
          .all()
      : [];
  const candidates = summary
    ? []
    : rows.length > 0
      ? db
          .select()
          .from(mediaCandidates)
          .where(
            and(
              eq(mediaCandidates.projectId, projectId),
              eq(mediaCandidates.targetKind, "storyboard"),
              inArray(
                mediaCandidates.targetId,
                rows.map((r) => r.id),
              ),
            ),
          )
          .all()
      : [];

  return NextResponse.json({
    storyboards: rows,
    storyboardAssets: assetLinks,
    mediaCandidates: candidates,
  });
}

const CreateBody = z.object({
  scriptEpisodeId: z.string(),
  visualPrompt: z.string().default(""),
  durationSec: z.number().positive().default(3),
  sceneNo: z.number().int().nonnegative().optional(),
});

/** Create a storyboard row for an episode, appended after the existing rows. */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = CreateBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { scriptEpisodeId, visualPrompt, durationSec, sceneNo } = parsed.data;

  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id, episode: scriptEpisodes.episode })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "episode_not_found" }, { status: 404 });

  const last = db
    .select({ order: storyboards.order, sceneNo: storyboards.sceneNo })
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, scriptEpisodeId)),
    )
    .orderBy(desc(storyboards.order))
    .get();

  const timestamp = now();
  const row = {
    id: newId("stb"),
    projectId,
    scriptEpisodeId,
    episode: episode.episode,
    sceneNo: sceneNo ?? last?.sceneNo ?? 1,
    order: (last?.order ?? -1) + 1,
    durationSec,
    visualPrompt,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(storyboards).values(row).run();
  // Project the new shot into a video track immediately (no manual build step).
  buildEpisodeTracks(db, projectId, scriptEpisodeId);
  return NextResponse.json({ storyboard: row });
}

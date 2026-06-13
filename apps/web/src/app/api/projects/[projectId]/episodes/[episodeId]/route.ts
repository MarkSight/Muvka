import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  episodeProductionWorkspaces,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboards,
  versionSnapshots,
  videoTracks,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

function getEpisode(projectId: string, episodeId: string) {
  const { db } = serverContext();
  return db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
}

export async function GET(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const episode = getEpisode(projectId, episodeId);
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ episode });
}

const PutBody = z.object({
  episode: z.number().int().positive().optional(),
  name: z.string().optional(),
  content: z.string().optional(),
  note: z.string().default(""),
});

export async function PUT(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const current = getEpisode(projectId, episodeId);
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PutBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  // Snapshot the previous version for rollback before overwriting content.
  if (parsed.data.content !== undefined && current.content.length > 0) {
    db.insert(versionSnapshots)
      .values({
        id: newId("ver"),
        projectId,
        objectKind: "script_episode",
        objectId: current.id,
        version: current.version,
        snapshot: JSON.stringify({ name: current.name, content: current.content }),
        note: parsed.data.note,
        createdAt: now(),
      })
      .run();
  }

  db.update(scriptEpisodes)
    .set({
      ...(parsed.data.episode !== undefined ? { episode: parsed.data.episode } : {}),
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.content !== undefined ? { content: parsed.data.content } : {}),
      version: current.version + 1,
      updatedAt: now(),
    })
    .where(eq(scriptEpisodes.id, current.id))
    .run();

  return NextResponse.json({ episode: getEpisode(projectId, episodeId) });
}

/**
 * Delete an episode script. Its workspaces and asset links go with it;
 * storyboards/tracks are detached (scriptEpisodeId null), never destroyed.
 */
export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const current = getEpisode(projectId, episodeId);
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  db.delete(episodeProductionWorkspaces)
    .where(eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId))
    .run();
  db.delete(scriptEpisodeAssets).where(eq(scriptEpisodeAssets.scriptEpisodeId, episodeId)).run();
  db.update(storyboards)
    .set({ scriptEpisodeId: null })
    .where(eq(storyboards.scriptEpisodeId, episodeId))
    .run();
  db.update(videoTracks)
    .set({ scriptEpisodeId: null })
    .where(eq(videoTracks.scriptEpisodeId, episodeId))
    .run();
  db.delete(scriptEpisodes).where(eq(scriptEpisodes.id, episodeId)).run();
  return NextResponse.json({ ok: true });
}

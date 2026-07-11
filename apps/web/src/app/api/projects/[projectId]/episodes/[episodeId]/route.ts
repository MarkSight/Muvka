import { serverContext } from "@/lib/server/context";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { saveScriptEpisode } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import {
  episodeProductionWorkspaces,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboards,
  videoTracks,
} from "@markartland/db";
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
  expectedVersion: z.number().int().nonnegative().optional(),
});

export async function PUT(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const current = getEpisode(projectId, episodeId);
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PutBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  // saveScriptEpisode requires episode/name/content to be present (not optional)
  // because it models the episode as a full document, not a partial patch.
  const episode = parsed.data.episode ?? current.episode;
  const name = parsed.data.name ?? current.name;
  const content = parsed.data.content ?? current.content;

  const { db } = serverContext();
  const context: OperationContext = createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `put-episode-${episodeId}-${crypto.randomUUID()}`,
    ...(parsed.data.expectedVersion === undefined
      ? {}
      : { expectedVersion: parsed.data.expectedVersion }),
  });
  const result = saveScriptEpisode(db, context, {
    id: episodeId,
    episode,
    name,
    content,
    note: parsed.data.note,
  });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  }
  return NextResponse.json({
    episode: result.value,
    version: result.version,
    reused: result.reused,
  });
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

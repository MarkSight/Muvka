import { serverContext } from "@/lib/server/context";
import { saveScriptEpisode } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { deleteScriptEpisodes } from "@/lib/server/dataObjects/scriptEpisodeCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { scriptEpisodes } from "@markartland/db";
import { newId } from "@markartland/shared";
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
  expectedVersion: z.number().int().nonnegative(),
});

export async function PUT(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const current = getEpisode(projectId, episodeId);
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = saveScriptEpisode(
    db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: newId("op"),
      expectedVersion: parsed.data.expectedVersion,
    },
    {
      id: current.id,
      episode: parsed.data.episode ?? current.episode,
      name: parsed.data.name ?? current.name,
      content: parsed.data.content ?? current.content,
      structured: current.structured,
      note: parsed.data.note,
    },
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.code }, { status: domainErrorStatus(result.code) });
  }
  return NextResponse.json({ episode: result.value });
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
  const result = deleteScriptEpisodes(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    [episodeId],
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.code }, { status: domainErrorStatus(result.code) });
  }
  return NextResponse.json({ ok: true });
}

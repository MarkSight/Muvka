import { serverContext } from "@/lib/server/context";
import { saveScriptEpisode } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { scriptEpisodes } from "@markartland/db";
import { newId, nextAvailableEpisode, parseEpisodeNumber } from "@markartland/shared";
import { asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** List the project's script episodes (summaries — content via [episodeId]). */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const rows = db
    .select({
      id: scriptEpisodes.id,
      episode: scriptEpisodes.episode,
      name: scriptEpisodes.name,
      extractState: scriptEpisodes.extractState,
      errorReason: scriptEpisodes.errorReason,
      version: scriptEpisodes.version,
      createdAt: scriptEpisodes.createdAt,
      updatedAt: scriptEpisodes.updatedAt,
    })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .orderBy(asc(scriptEpisodes.episode), asc(scriptEpisodes.createdAt))
    .all();
  return NextResponse.json({ episodes: rows });
}

const CreateBody = z.object({
  episode: z.number().int().positive().optional(),
  name: z.string().default(""),
  content: z.string().default(""),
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
  const siblings = db
    .select({ episode: scriptEpisodes.episode })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const nextEpisode = nextAvailableEpisode(siblings.map((row) => row.episode));
  const result = saveScriptEpisode(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    {
      id: newId("sep"),
      episode: parsed.data.episode ?? parseEpisodeNumber(parsed.data.name) ?? nextEpisode,
      name: parsed.data.name || `EP${String(nextEpisode).padStart(2, "0")}`,
      content: parsed.data.content,
    },
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.code }, { status: domainErrorStatus(result.code) });
  }
  return NextResponse.json({ episode: result.value });
}

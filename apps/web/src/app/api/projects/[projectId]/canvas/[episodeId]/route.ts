import { serverContext } from "@/lib/server/context";
import { saveEpisodeWorkspace } from "@/lib/server/dataObjects/documentCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { episodeProductionWorkspaces, scriptEpisodes } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Per-episode infinite-canvas layout. The canvas itself is a view over real
 * assets/storyboards/tracks; only the spatial layout (node positions + viewport)
 * is persisted here, in the episode production workspace table under the
 * `infinite_canvas` kind — one row per episode, no schema change.
 */
const KIND = "infinite_canvas";

async function resolve(projectId: string, episodeId: string) {
  const project = await requireProject(projectId);
  if (!project) return null;
  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  return episode ? db : null;
}

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; episodeId: string }> },
) {
  const { projectId, episodeId } = await ctx.params;
  const db = await resolve(projectId, episodeId);
  if (!db) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const row = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        eq(episodeProductionWorkspaces.kind, KIND),
      ),
    )
    .get();
  return NextResponse.json({ layout: (row?.structured as Record<string, unknown>) ?? {} });
}

const PutBody = z.object({ layout: z.record(z.unknown()) });

export async function PUT(
  req: Request,
  ctx: { params: Promise<{ projectId: string; episodeId: string }> },
) {
  const { projectId, episodeId } = await ctx.params;
  const db = await resolve(projectId, episodeId);
  if (!db) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        eq(episodeProductionWorkspaces.kind, KIND),
      ),
    )
    .get();

  const result = saveEpisodeWorkspace(
    db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: newId("op"),
      expectedVersion: current?.version,
    },
    {
      scriptEpisodeId: episodeId,
      kind: KIND,
      content: current?.content ?? "",
      structured: parsed.data.layout,
    },
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "version_conflict" ? 409 : 400 },
    );
  return NextResponse.json({ ok: true });
}

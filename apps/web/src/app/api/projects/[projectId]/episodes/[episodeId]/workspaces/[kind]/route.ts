import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { episodeProductionWorkspaces, scriptEpisodes, versionSnapshots } from "@markartland/db";
import { ProductionWorkspaceKind, newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string; kind: string }> };

/** Episode-scoped production workspaces: unique per (project, episode, kind). */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, episodeId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!ProductionWorkspaceKind.safeParse(kind).success) {
    return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });
  }

  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const row = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        eq(episodeProductionWorkspaces.kind, kind),
      ),
    )
    .get();
  return NextResponse.json({ workspace: row ?? null });
}

const PutBody = z.object({
  content: z.string(),
  structured: z.record(z.unknown()).optional(),
  note: z.string().default(""),
});

export async function PUT(req: Request, ctx: Params) {
  const { projectId, episodeId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!ProductionWorkspaceKind.safeParse(kind).success) {
    return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });
  }

  const parsed = PutBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
        eq(episodeProductionWorkspaces.kind, kind),
      ),
    )
    .get();

  if (!current) {
    // Episode workspaces are created lazily on first write.
    const created = {
      id: newId("epw"),
      projectId,
      scriptEpisodeId: episodeId,
      kind,
      content: parsed.data.content,
      structured: parsed.data.structured ?? {},
      version: 0,
      updatedAt: now(),
    };
    db.insert(episodeProductionWorkspaces).values(created).run();
    return NextResponse.json({ workspace: created });
  }

  // Snapshot the previous version for rollback before overwriting.
  if (current.content.length > 0) {
    db.insert(versionSnapshots)
      .values({
        id: newId("ver"),
        projectId,
        objectKind: `episode_workspace:${kind}`,
        objectId: current.id,
        version: current.version,
        snapshot: JSON.stringify({ content: current.content, structured: current.structured }),
        note: parsed.data.note,
        createdAt: now(),
      })
      .run();
  }

  db.update(episodeProductionWorkspaces)
    .set({
      content: parsed.data.content,
      ...(parsed.data.structured ? { structured: parsed.data.structured } : {}),
      version: current.version + 1,
      updatedAt: now(),
    })
    .where(eq(episodeProductionWorkspaces.id, current.id))
    .run();

  const updated = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(eq(episodeProductionWorkspaces.id, current.id))
    .get();
  return NextResponse.json({ workspace: updated });
}

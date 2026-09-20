import { serverContext } from "@/lib/server/context";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { saveEpisodeWorkspace } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { episodeProductionWorkspaces, scriptEpisodes } from "@markartland/db";
import { ProductionWorkspaceKind } from "@markartland/shared";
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
  expectedVersion: z.number().int().nonnegative().optional(),
});

export async function PUT(req: Request, ctx: Params) {
  const { projectId, episodeId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!ProductionWorkspaceKind.safeParse(kind).success) {
    return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });
  }

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const context: OperationContext = createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `put-episode-workspace-${episodeId}-${kind}-${crypto.randomUUID()}`,
    ...(parsed.data.expectedVersion === undefined
      ? {}
      : { expectedVersion: parsed.data.expectedVersion }),
  });
  const result = saveEpisodeWorkspace(db, context, {
    scriptEpisodeId: episodeId,
    kind,
    content: parsed.data.content,
    ...(parsed.data.structured ? { structured: parsed.data.structured } : {}),
    note: parsed.data.note,
  });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  }
  return NextResponse.json({
    workspace: result.value,
    version: result.version,
    reused: result.reused,
  });
}

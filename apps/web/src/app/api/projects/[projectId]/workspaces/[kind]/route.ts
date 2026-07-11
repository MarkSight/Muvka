import { serverContext } from "@/lib/server/context";
import { saveScriptWorkspace } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { scriptWorkspaces } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Project-level planning workspaces only. Episode scripts live under
 * /episodes, and production workspaces are episode-scoped under
 * /episodes/[episodeId]/workspaces/[kind].
 */
const SCRIPT_KINDS = new Set(["skeleton", "strategy"]);

function tableFor(kind: string) {
  if (SCRIPT_KINDS.has(kind)) return scriptWorkspaces;
  return null;
}

type Params = { params: Promise<{ projectId: string; kind: string }> };

export async function GET(_req: Request, ctx: Params) {
  const { projectId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const table = tableFor(kind);
  if (!table) return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });

  const { db } = serverContext();
  const row = db
    .select()
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.kind, kind)))
    .get();
  return NextResponse.json({ workspace: row ?? null });
}

const PutBody = z.object({
  content: z.string(),
  structured: z.record(z.unknown()).optional(),
  note: z.string().default(""),
  expectedVersion: z.number().int().nonnegative(),
});

export async function PUT(req: Request, ctx: Params) {
  const { projectId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const table = tableFor(kind);
  if (!table) return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });

  const parsed = PutBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const current = db
    .select()
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.kind, kind)))
    .get();
  if (!current) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const result = saveScriptWorkspace(
    db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: newId("op"),
      expectedVersion: parsed.data.expectedVersion,
    },
    {
      kind,
      content: parsed.data.content,
      structured: parsed.data.structured,
      note: parsed.data.note,
    },
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.code }, { status: domainErrorStatus(result.code) });
  }
  return NextResponse.json({ workspace: result.value });
}

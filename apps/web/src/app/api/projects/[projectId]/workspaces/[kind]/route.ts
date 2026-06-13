import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { scriptWorkspaces, versionSnapshots } from "@markartland/db";
import { newId, now } from "@markartland/shared";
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

  // Snapshot the previous version for rollback before overwriting.
  if (current.content.length > 0) {
    db.insert(versionSnapshots)
      .values({
        id: newId("ver"),
        projectId,
        objectKind: `workspace:${kind}`,
        objectId: current.id,
        version: current.version,
        snapshot: JSON.stringify({ content: current.content, structured: current.structured }),
        note: parsed.data.note,
        createdAt: now(),
      })
      .run();
  }

  db.update(table)
    .set({
      content: parsed.data.content,
      ...(parsed.data.structured ? { structured: parsed.data.structured } : {}),
      version: current.version + 1,
      updatedAt: now(),
    })
    .where(eq(table.id, current.id))
    .run();

  const updated = db.select().from(table).where(eq(table.id, current.id)).get();
  return NextResponse.json({ workspace: updated });
}

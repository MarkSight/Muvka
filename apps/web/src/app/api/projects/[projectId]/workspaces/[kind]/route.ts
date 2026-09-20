import { serverContext } from "@/lib/server/context";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { saveScriptWorkspace } from "@/lib/server/dataObjects/documentCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { scriptWorkspaces } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const SCRIPT_KINDS = new Set(["skeleton", "strategy", "clip_plan"]);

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
  expectedVersion: z.number().int().nonnegative().optional(),
});

export async function PUT(req: Request, ctx: Params) {
  const { projectId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!tableFor(kind)) return NextResponse.json({ error: "unknown_workspace" }, { status: 400 });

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
    operationId: `put-workspace-${kind}-${crypto.randomUUID()}`,
    ...(parsed.data.expectedVersion === undefined
      ? {}
      : { expectedVersion: parsed.data.expectedVersion }),
  });
  const result = saveScriptWorkspace(db, context, {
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

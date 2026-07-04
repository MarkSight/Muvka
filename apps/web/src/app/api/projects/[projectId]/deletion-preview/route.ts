import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { previewProjectDeletion } from "@/lib/server/projectDeletion";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId, { includeDeleted: true });
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  return NextResponse.json(previewProjectDeletion(db, projectId));
}

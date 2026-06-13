import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { versionSnapshots } from "@markartland/db";
import { and, desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; kind: string }> };

/** Version history for a workspace (rollback support). */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const rows = db
    .select()
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, `workspace:${kind}`),
      ),
    )
    .orderBy(desc(versionSnapshots.version))
    .limit(50)
    .all();
  return NextResponse.json({ versions: rows });
}

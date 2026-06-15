import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { assets } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  sourceProjectId: z.string().min(1),
  sourceAssetId: z.string().min(1),
});

/**
 * Copy an asset from another of the user's projects into this one. Media paths
 * (absolute local paths or remote ComfyUI URLs) are reused as-is — the media
 * route serves any path inside the data dir regardless of project — so no file
 * copy is needed. Episode/storyboard links are intentionally NOT carried over;
 * the copy starts unlinked in the destination project.
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { sourceProjectId, sourceAssetId } = parsed.data;

  // The source project must also belong to the user.
  const sourceProject = await requireProject(sourceProjectId);
  if (!sourceProject) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const { db } = serverContext();
  const source = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, sourceAssetId), eq(assets.projectId, sourceProjectId)))
    .get();
  if (!source) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const timestamp = now();
  const copy = {
    ...source,
    id: newId("ast"),
    projectId,
    relatedScriptIds: [],
    relatedStoryboardIds: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(assets).values(copy).run();
  return NextResponse.json({ asset: copy });
}

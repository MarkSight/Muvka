import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { deleteAssetRows, hasPatchChanges } from "@/lib/server/mediaMutations";
import { assets, normalizeStoredRef } from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

const PatchBody = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  prompt: z.string().optional(),
  referenceImagePath: z.string().nullable().optional(),
  voiceId: z.string().nullable().optional(),
});

export async function PATCH(req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const patch = { ...parsed.data };
  if ("referenceImagePath" in patch) {
    try {
      patch.referenceImagePath = normalizeStoredRef(patch.referenceImagePath);
    } catch {
      return NextResponse.json({ error: "invalid_local_ref" }, { status: 400 });
    }
  }
  const current = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)))
    .get();
  if (current && hasPatchChanges(current, patch)) {
    db.update(assets)
      .set({ ...patch, updatedAt: now() })
      .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)))
      .run();
  }
  const updated = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)))
    .get();
  return NextResponse.json({ asset: updated ?? null });
}

export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const count = deleteAssetRows(db, projectId, [assetId], taskCenter);
  return NextResponse.json({ ok: true, count });
}

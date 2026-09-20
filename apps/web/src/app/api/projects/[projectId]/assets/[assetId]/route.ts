import { serverContext } from "@/lib/server/context";
import { deleteAssets, updateAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assets, normalizeStoredRef } from "@markartland/db";
import { newId } from "@markartland/shared";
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
  tags: z.array(z.string()).optional(),
});

export async function PATCH(req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const patch = { ...parsed.data };
  if ("referenceImagePath" in patch) {
    try {
      patch.referenceImagePath = normalizeStoredRef(patch.referenceImagePath);
    } catch {
      return NextResponse.json({ error: "invalid_local_ref" }, { status: 400 });
    }
  }
  const result = updateAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    assetId,
    patch,
  );
  return NextResponse.json({ asset: result.ok ? result.value : null });
}

export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const result = deleteAssets(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    [assetId],
    taskCenter,
  );
  return NextResponse.json({ ok: true, count: result.ok ? result.value.count : 0 });
}

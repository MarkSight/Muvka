import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { derivedAssets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; derivedId: string }> };

const PatchBody = z.object({
  name: z.string().optional(),
  prompt: z.string().optional(),
  usageScenario: z.string().optional(),
});

/** Edit a derived asset (variation) — name, prompt, or usage scenario. */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, derivedId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  db.update(derivedAssets)
    .set({ ...parsed.data })
    .where(and(eq(derivedAssets.id, derivedId), eq(derivedAssets.projectId, projectId)))
    .run();
  const updated = db.select().from(derivedAssets).where(eq(derivedAssets.id, derivedId)).get();
  return NextResponse.json({ derivedAsset: updated ?? null });
}

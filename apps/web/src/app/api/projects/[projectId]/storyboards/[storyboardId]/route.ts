import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { hasPatchChanges } from "@/lib/server/mediaMutations";
import { storyboards } from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; storyboardId: string }> };

const PatchBody = z.object({
  visualPrompt: z.string().optional(),
  durationSec: z.number().positive().optional(),
  sceneNo: z.number().int().nonnegative().optional(),
  order: z.number().int().nonnegative().optional(),
});

/** Edit a storyboard row's prompt, duration, or ordering. */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, storyboardId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  if (current && hasPatchChanges(current, parsed.data)) {
    db.update(storyboards)
      .set({ ...parsed.data, updatedAt: now() })
      .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
      .run();
  }
  const updated = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  return NextResponse.json({ storyboard: updated ?? null });
}

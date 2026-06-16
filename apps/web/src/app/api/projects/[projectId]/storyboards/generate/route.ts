import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { storyboards } from "@markartland/db";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  storyboardIds: z.array(z.string()).min(1),
  model: z.string().nullable().default(null),
});

/** Enqueue storyboard image (re)generation — same task the worker drives for the `storyboard` image target. */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db, taskCenter } = serverContext();
  const model = parsed.data.model ?? defaultModelRefForKind(db, projectId, "image");
  const rows = db
    .select({ id: storyboards.id, sceneNo: storyboards.sceneNo, order: storyboards.order })
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), inArray(storyboards.id, parsed.data.storyboardIds)),
    )
    .all();

  const taskIds: string[] = [];
  for (const row of rows) {
    db.update(storyboards)
      .set({ generationState: "queued", needsImageGeneration: true })
      .where(eq(storyboards.id, row.id))
      .run();
    taskIds.push(
      taskCenter.create({
        projectId,
        type: "storyboard_image_generation",
        relatedObject: { kind: "storyboard", id: row.id },
        model,
        description: `Generate storyboard image: ${row.sceneNo}-${row.order + 1}`,
      }).id,
    );
  }
  return NextResponse.json({ taskIds });
}

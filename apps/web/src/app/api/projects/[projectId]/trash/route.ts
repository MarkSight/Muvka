import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { moveProjectToTrash } from "@/lib/server/projectDeletion";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

const TrashBody = z.object({
  mediaKinds: z.array(z.enum(["image", "video", "audio"])).default([]),
});

export async function POST(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = TrashBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  const preview = moveProjectToTrash(db, taskCenter, projectId, parsed.data.mediaKinds);
  return NextResponse.json({ ok: true, preview });
}

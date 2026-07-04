import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { purgeProject } from "@/lib/server/projectDeletion";
import { resolveProjectScenario } from "@/lib/server/scenarios";
import { projects } from "@markartland/db";
import { now, pickEditableProjectPatch } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  // Server-resolved scenario (DB override → builtin → comic_drama fallback)
  // rides along so the client nav never re-implements the merge.
  const scenario = resolveProjectScenario(serverContext().db, project.projectType);
  return NextResponse.json({ project, scenario });
}

const PatchBody = z.object({
  name: z.string().min(1).optional(),
  intro: z.string().optional(),
  genre: z.string().optional(),
  artStyle: z.string().optional(),
  directorStyleId: z.string().nullable().optional(),
  episodeCount: z.number().int().positive().optional(),
  episodeDurationSec: z.number().int().positive().optional(),
  videoRatio: z.string().optional(),
  imageQuality: z.string().optional(),
  defaultTextModel: z.string().nullable().optional(),
  defaultImageModel: z.string().nullable().optional(),
  defaultVideoModel: z.string().nullable().optional(),
  defaultTtsModel: z.string().nullable().optional(),
});

export async function PATCH(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  db.update(projects)
    .set({ ...pickEditableProjectPatch(parsed.data), updatedAt: now() })
    .where(eq(projects.id, projectId))
    .run();
  const updated = db.select().from(projects).where(eq(projects.id, projectId)).get();
  return NextResponse.json({ project: updated });
}

const DeleteBody = z.object({
  mediaKinds: z.array(z.enum(["image", "video", "audio"])).optional(),
});

export async function DELETE(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId, { includeDeleted: true });
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const body = await req.json().catch(() => ({}));
  const parsed = DeleteBody.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db, taskCenter } = serverContext();
  const result = purgeProject(db, taskCenter, projectId, parsed.data.mediaKinds);
  return NextResponse.json(result);
}

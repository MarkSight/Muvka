import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { purgeOwnedProject, updateProject } from "@/lib/server/dataObjects/projectCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { resolveProjectScenario } from "@/lib/server/scenarios";
import { newId } from "@markartland/shared";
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
});

export async function PATCH(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = updateProject(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    userId,
    projectId,
    parsed.data,
  );
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 404 });
  return NextResponse.json({ project: result.value });
}

const DeleteBody = z.object({
  mediaKinds: z.array(z.enum(["image", "video", "audio"])).optional(),
});

export async function DELETE(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId, { includeDeleted: true });
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const body = await readJsonBodyOrNull(req);
  const parsed = DeleteBody.safeParse(body);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = purgeOwnedProject(db, taskCenter, userId, projectId, parsed.data.mediaKinds);
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 404 });
  return NextResponse.json(result.value);
}

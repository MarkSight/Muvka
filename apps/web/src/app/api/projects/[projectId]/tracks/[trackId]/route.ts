import { serverContext } from "@/lib/server/context";
import { deleteTracks, updateTrack } from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; trackId: string }> };

const PatchBody = z.object({
  prompt: z.string().optional(),
  durationSec: z.number().positive().optional(),
  model: z.string().nullable().optional(),
  selectedCandidateId: z.string().nullable().optional(),
  order: z.number().int().nonnegative().optional(),
});

export async function PATCH(req: Request, ctx: Params) {
  const { projectId, trackId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = updateTrack(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    trackId,
    parsed.data,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ track: result.value });
}

export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, trackId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const result = deleteTracks(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    [trackId],
    taskCenter,
  );
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 400 });
  return NextResponse.json({ ok: true, count: result.value.count });
}

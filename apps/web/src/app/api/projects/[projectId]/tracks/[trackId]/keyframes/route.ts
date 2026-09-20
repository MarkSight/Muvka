import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { replaceTrackKeyframes } from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  keyframes: z
    .array(
      z.object({
        sourceKind: z.enum(["asset", "derived_asset", "storyboard_image"]),
        sourceId: z.string().min(1),
        holdSec: z.number().min(1).max(6),
        segmentNote: z.string().default(""),
      }),
    )
    .max(10),
});

export async function PUT(
  req: Request,
  ctx: { params: Promise<{ projectId: string; trackId: string }> },
) {
  const { projectId, trackId } = await ctx.params;
  if (!(await requireProject(projectId)))
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = replaceTrackKeyframes(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: `keyframes:${trackId}` },
    trackId,
    parsed.data.keyframes,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  return NextResponse.json(result.value);
}

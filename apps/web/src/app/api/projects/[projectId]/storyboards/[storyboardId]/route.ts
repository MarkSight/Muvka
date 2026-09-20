import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { applyStoryboardEdit } from "@/lib/server/storyboardWrite";
import { NextResponse } from "next/server";
import { PatchBody } from "./contract";

type Params = { params: Promise<{ projectId: string; storyboardId: string }> };

export async function PATCH(req: Request, ctx: Params) {
  const { projectId, storyboardId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  // Normalise the deprecated old field name to the canonical one
  // so applyStoryboardEdit only needs to handle associatedAssetsIds.
  const patch = {
    ...parsed.data,
    ...("associateAssetsIds" in parsed.data && !("associatedAssetsIds" in parsed.data)
      ? { associatedAssetsIds: parsed.data.associateAssetsIds }
      : {}),
  };

  const { db } = serverContext();
  const result = applyStoryboardEdit(db, projectId, storyboardId, patch);
  if ("error" in result) {
    const notFound = result.error === "Storyboard not found";
    return NextResponse.json(
      { error: notFound ? "not_found" : result.error },
      { status: notFound ? 404 : 400 },
    );
  }
  return NextResponse.json({ storyboard: result.storyboard });
}

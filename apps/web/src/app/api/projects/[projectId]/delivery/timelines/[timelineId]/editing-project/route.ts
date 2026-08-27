import { serverContext } from "@/lib/server/context";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { getDeliveryTimeline } from "@/lib/server/deliveryTimeline";
import {
  assertEditingProjectWritable,
  buildEditingProject,
  createLocalMediaResolver,
} from "@/lib/server/editingProjectExport";
import { buildEditingProjectFileName } from "@/lib/server/exportFilename";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; timelineId: string }> };

/**
 * D-017: synchronous pure projection — no task is created (no long-running
 * work, no provider call). `missing` non-empty is returned as a structured
 * error listing the missing entries; no file is produced in that case.
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, timelineId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const context = createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `export-editing-project-${timelineId}-${crypto.randomUUID()}`,
  });
  const snapshot = getDeliveryTimeline(db, context, timelineId);
  if (!snapshot.ok) {
    return NextResponse.json(
      { error: snapshot.code, message: snapshot.message },
      { status: domainErrorStatus(snapshot.code) },
    );
  }

  const result = buildEditingProject(snapshot.value, createLocalMediaResolver(db));
  if (result.missing.length > 0) {
    return NextResponse.json(
      { error: "editing_project_missing_media", missing: result.missing },
      { status: 422 },
    );
  }
  assertEditingProjectWritable(result); // D-015 write-guard: never respond with xml when missing is non-empty

  return NextResponse.json({
    xml: result.xml,
    unmapped: result.unmapped,
    filename: buildEditingProjectFileName({ timelineKey: snapshot.value.timeline.timelineKey }),
  });
}

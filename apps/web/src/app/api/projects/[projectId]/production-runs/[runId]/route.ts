import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readRunView } from "@/lib/server/productionRunReadModel";
import { NextResponse } from "next/server";

/**
 * I-03 — single production run view.
 *
 * GET /api/projects/:projectId/production-runs/:runId
 *   Returns the full RunView and event list for a single run.
 *   No side effects — this is a pure read.
 */

type Params = { params: Promise<{ projectId: string; runId: string }> };

export async function GET(_request: Request, context: Params) {
  const { projectId, runId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { db } = serverContext();
  const result = readRunView(db, runId);

  if (!result.ok) {
    return NextResponse.json(
      {
        error: result.code,
        message: result.message,
        ...(result.details === undefined ? {} : { details: result.details }),
      },
      { status: domainErrorStatus(result.code) },
    );
  }

  // Verify the run belongs to the project
  if (result.value.view.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  return NextResponse.json({
    view: result.value.view,
    events: result.value.events,
  });
}

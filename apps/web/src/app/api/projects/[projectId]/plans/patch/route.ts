import { serverContext } from "@/lib/server/context";
import { readCreativePlanSummary } from "@/lib/server/creativePlanReadModel";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";
import {
  commitPlanPatch,
  previewPlanPatch,
  readCreativePlan,
} from "@/lib/server/dataObjects/creativePlanCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { PlanPatchSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const MAX_BODY_BYTES = 64 * 1024;
type Params = { params: Promise<{ projectId: string }> };
const Body = z
  .object({
    mode: z.enum(["preview", "commit"]),
    patch: PlanPatchSchema,
    requestId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

function failure(error: { code: string; message: string; retryable?: boolean; details?: unknown }) {
  const status = error.code === "not_found" ? 404 : error.code === "version_conflict" ? 409 : 400;
  return NextResponse.json(
    {
      error: error.code,
      message: error.message,
      retryable: error.retryable ?? false,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
    { status },
  );
}

export async function POST(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let raw: unknown;
  try {
    raw = await readJsonBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  if (parsed.data.mode === "preview") {
    const result = previewPlanPatch(db, projectId, { patch: parsed.data.patch });
    return result.ok ? NextResponse.json({ preview: result.value }) : failure(result);
  }
  if (!parsed.data.requestId) {
    return NextResponse.json(
      { error: "invalid_input", message: "requestId is required" },
      { status: 400 },
    );
  }

  const result = commitPlanPatch(
    db,
    createOperationContext({
      projectId,
      actor: "user",
      source: "api",
      operationId: `commit-plan-patch-${crypto.randomUUID()}`,
    }),
    { patch: parsed.data.patch, requestId: parsed.data.requestId },
  );
  if (!result.ok) return failure(result);
  const summary = readCreativePlanSummary(db, projectId);
  const current = readCreativePlan(db, projectId);
  return NextResponse.json({
    planId: result.value.plan.planId,
    revision: result.value.revision,
    reused: result.reused ?? false,
    summary: summary.ok ? summary.value : null,
    plan: current.ok ? current.value.plan : result.value.plan,
  });
}

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { createPlanForProject } from "@/lib/server/creationCommands";
import { readCreativePlanSummary } from "@/lib/server/creativePlanReadModel";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";
import { readCreativePlan } from "@/lib/server/dataObjects/creativePlanCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { PlanScenarioSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const MAX_BODY_BYTES = 32 * 1024;
type Params = { params: Promise<{ projectId: string }> };

const CreateBody = z
  .object({
    scenario: PlanScenarioSchema,
    brief: z.string().trim().min(1).max(20_000),
    title: z.string().trim().min(1).max(200).optional(),
    contentLocale: z.string().trim().min(2).max(32).optional(),
    requestId: z.string().trim().min(1).max(200),
  })
  .strict();

function failure(error: { code: string; message: string; retryable?: boolean; details?: unknown }) {
  const status =
    error.code === "not_found"
      ? 404
      : error.code === "already_exists" || error.code === "version_conflict"
        ? 409
        : 400;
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

function planResponse(projectId: string, plan: Awaited<ReturnType<typeof readCreativePlan>>) {
  if (!plan.ok) return failure(plan);
  const summary = readCreativePlanSummary(serverContext().db, projectId);
  if (!summary.ok) return failure(summary);
  return NextResponse.json({
    projectId,
    planId: plan.value.plan.planId,
    revision: plan.value.revision,
    scenario: plan.value.scenario,
    summary: summary.value,
  });
}

export async function GET(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const plan = readCreativePlan(serverContext().db, projectId);
  const planId = new URL(request.url).searchParams.get("planId");
  if (plan.ok && planId && plan.value.plan.planId !== planId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return planResponse(projectId, plan);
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
  const parsed = CreateBody.safeParse(raw);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  if (project.projectType !== parsed.data.scenario) {
    return NextResponse.json(
      { error: "invalid_input", message: "plan scenario must match project type" },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const result = createPlanForProject(
    db,
    createOperationContext({
      projectId,
      actor: "user",
      source: "api",
      operationId: `create-plan-${crypto.randomUUID()}`,
    }),
    { projectId, ...parsed.data },
  );
  if (!result.ok) return failure(result);
  const summaryResult = readCreativePlanSummary(db, projectId);
  return NextResponse.json(
    {
      projectId,
      planId: result.value.plan.planId,
      revision: result.value.revision,
      scenario: result.value.plan.scenario,
      reused: result.value.reused,
      summary: summaryResult.ok ? summaryResult.value : null,
    },
    { status: result.reused ? 200 : 201 },
  );
}

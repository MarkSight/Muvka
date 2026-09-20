import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { createProjectWithPlan } from "@/lib/server/creationCommands";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { PlanScenarioSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const MAX_BODY_BYTES = 32 * 1024;
const Body = z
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

export async function POST(request: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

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
  const result = createProjectWithPlan(
    db,
    createOperationContext({
      actor: "user",
      source: "api",
      operationId: `create-project-plan-${crypto.randomUUID()}`,
    }),
    { userId, ...parsed.data },
  );
  if (!result.ok) return failure(result);
  return NextResponse.json(
    {
      projectId: result.value.projectId,
      projectName: result.value.projectName,
      planId: result.value.plan.planId,
      revision: result.value.revision,
      scenario: result.value.plan.scenario,
      reused: result.value.reused,
    },
    { status: result.value.reused ? 200 : 201 },
  );
}

import { serverContext } from "@/lib/server/context";
import { type DomainFailure, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { controlRun } from "@/lib/server/dataObjects/productionRunCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * I-03 — run action submission.
 *
 * POST /api/projects/:projectId/production-runs/:runId/actions
 *   Submit an action to a run: start, pause, cancel, resume, appendResult.
 *   Validates against RunCommand schemas.
 */

const MAX_BODY_BYTES = 32 * 1024;
type Params = { params: Promise<{ projectId: string; runId: string }> };

const ActionBody = z
  .object({
    action: z.enum(["pause", "resume", "cancel"]),
    reason: z.string().max(2000).optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();

function invalidInput() {
  return NextResponse.json({ error: "invalid_input" }, { status: 400 });
}

function domainFailureResponse(failure: DomainFailure) {
  return NextResponse.json(
    {
      error: failure.code,
      message: failure.message,
      retryable: failure.retryable,
      ...(failure.details === undefined ? {} : { details: failure.details }),
    },
    { status: domainErrorStatus(failure.code) },
  );
}

function operationContext(projectId: string) {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `run-action-${crypto.randomUUID()}`,
  });
}

export async function POST(request: Request, context: Params) {
  const { projectId, runId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  let raw: unknown;
  try {
    raw = await readJsonBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }

  const parsed = ActionBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", issues: parsed.error.issues.slice(0, 10) },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);
  const contextWithRevision =
    parsed.data.expectedRevision === undefined
      ? ownerContext
      : { ...ownerContext, expectedVersion: parsed.data.expectedRevision };

  const controlInput = {
    runId,
    action: parsed.data.action,
    reason: parsed.data.reason,
    actor: "user",
  };

  const result = controlRun(db, contextWithRevision, controlInput);

  if (!result.ok) {
    return domainFailureResponse(result);
  }

  return NextResponse.json({
    run: {
      id: result.value.run.id,
      status: result.value.run.status,
      revision: result.value.run.revision,
      updatedAtMs: result.value.run.updatedAt,
    },
  });
}

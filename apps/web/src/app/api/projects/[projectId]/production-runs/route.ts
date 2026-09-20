import { serverContext } from "@/lib/server/context";
import { type DomainFailure, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { startProductionRun } from "@/lib/server/dataObjects/productionRunCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { type MarkArtLandDb, productionRuns } from "@markartland/db";
import { StartProductionRunInputSchema } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * I-03 — production runs collection resource.
 *
 * GET  /api/projects/:projectId/production-runs
 *   List production runs for a project, newest first.
 *
 * POST /api/projects/:projectId/production-runs
 *   Create a new production run. Requires body with planId, requestId, expectedRevision.
 *   Returns the created run or a 409 if revision is stale.
 */

const MAX_BODY_BYTES = 32 * 1024;

type Params = { params: Promise<{ projectId: string }> };

const ListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).max(10000).default(0),
  })
  .strict();

function invalidInput(parsed?: { error: { flatten: () => Record<string, unknown> } }) {
  return NextResponse.json(
    parsed
      ? { error: "invalid_input", fields: parsed.error.flatten() }
      : { error: "invalid_input" },
    { status: 400 },
  );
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
    operationId: `production-runs-${crypto.randomUUID()}`,
  });
}

/** List runs for a project, newest first. */
export async function GET(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const raw = Object.fromEntries(new URL(request.url).searchParams.entries());
  const parsed = ListQuery.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed);

  const { db } = serverContext();
  const rows = db
    .select({
      id: productionRuns.id,
      projectId: productionRuns.projectId,
      scenario: productionRuns.scenario,
      planId: productionRuns.planId,
      planRevision: productionRuns.planRevision,
      status: productionRuns.status,
      executionMode: productionRuns.executionMode,
      expectedDeliverables: productionRuns.expectedDeliverables,
      revision: productionRuns.revision,
      requestId: productionRuns.requestId,
      blockedReason: productionRuns.blockedReason,
      createdAt: productionRuns.createdAt,
      updatedAt: productionRuns.updatedAt,
    })
    .from(productionRuns)
    .where(eq(productionRuns.projectId, projectId))
    .orderBy(desc(productionRuns.createdAt))
    .limit(parsed.data.limit)
    .offset(parsed.data.offset)
    .all();

  return NextResponse.json({
    runs: rows.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      scenario: row.scenario,
      planId: row.planId,
      planRevision: row.planRevision,
      status: row.status,
      executionMode: row.executionMode,
      expectedDeliverables: row.expectedDeliverables,
      revision: row.revision,
      requestId: row.requestId,
      blockedReason: row.blockedReason,
      createdAtMs: row.createdAt,
      updatedAtMs: row.updatedAt,
    })),
  });
}

/** Create a new production run. */
export async function POST(request: Request, context: Params) {
  const { projectId } = await context.params;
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

  // Validate the body shape.
  const bodyParsed = z
    .object({
      planId: z.string().min(1).max(128),
      requestId: z.string().min(1).max(200),
      expectedRevision: z.number().int().nonnegative().default(0),
      deliverableIds: z.array(z.string().min(1).max(128)).min(1).max(500),
      executionMode: z.enum(["auto", "preview", "interactive"]).default("auto"),
    })
    .strict()
    .safeParse(raw);

  if (!bodyParsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: bodyParsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);

  const startInput = {
    projectId,
    planRef: {
      planId: bodyParsed.data.planId,
      revision: bodyParsed.data.expectedRevision,
    },
    deliverableIds: bodyParsed.data.deliverableIds,
    executionMode: bodyParsed.data.executionMode,
    requestId: bodyParsed.data.requestId,
    expectedRevision: bodyParsed.data.expectedRevision,
    actor: "user",
  };

  const result = startProductionRun(db, ownerContext, startInput);

  if (!result.ok) {
    if (result.code === "version_conflict") {
      return NextResponse.json(
        {
          error: "version_conflict",
          message: "stale plan revision; expected revision does not match current plan",
          retryable: true,
        },
        { status: 409 },
      );
    }
    return domainFailureResponse(result);
  }

  return NextResponse.json(
    {
      run: {
        id: result.value.run.id,
        projectId: result.value.run.projectId,
        status: result.value.run.status,
        planId: result.value.run.planId,
        planRevision: result.value.run.planRevision,
        revision: result.value.run.revision,
        requestId: result.value.run.requestId,
        createdAtMs: result.value.run.createdAt,
        updatedAtMs: result.value.run.updatedAt,
      },
      reused: result.reused ?? false,
    },
    { status: 201 },
  );
}

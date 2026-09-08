import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  type DomainFailure,
  type OperationContext,
  createOperationContext,
} from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import {
  readProductionDecision,
  requestProductionDecision,
  resolveRunDecision,
} from "@/lib/server/productionDecisions";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { type MarkArtLandDb, productionEvents, productionRuns } from "@markartland/db";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * I-03 — production run decisions resource.
 *
 * GET  /api/projects/:projectId/production-runs/:runId/decisions
 *   List pending decisions for a run.
 *
 * POST /api/projects/:projectId/production-runs/:runId/decisions
 *   Resolve a pending decision. Requires decisionId, answer, userId.
 *   The userId must match the authenticated user — arbitrary userId forgery
 *   is rejected.
 */

const MAX_BODY_BYTES = 32 * 1024;
type Params = { params: Promise<{ projectId: string; runId: string }> };

const ResolveDecisionBody = z
  .object({
    decisionId: z.string().min(1).max(128),
    resolution: z.enum(["approved", "revised", "cancelled"]),
    payload: z.record(z.unknown()).default({}),
    answeredBy: z.string().min(1).max(200),
    displayedSnapshotHash: z.string().min(1).max(256),
  })
  .strict();

function invalidInput() {
  return NextResponse.json({ error: "invalid_input" }, { status: 400 });
}

function unauthorized() {
  return NextResponse.json({ error: "unauthorized" }, { status: 403 });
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

async function requireActorId(): Promise<string | NextResponse> {
  const actorId = await currentUserId();
  return actorId ?? NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

function isResponse(value: unknown): value is NextResponse {
  return value instanceof Response;
}

function operationContext(projectId: string) {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `run-decisions-${crypto.randomUUID()}`,
  });
}

/** List pending decisions for a run. */
export async function GET(_request: Request, context: Params) {
  const { projectId, runId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { db } = serverContext();

  // Verify the run exists and belongs to the project.
  const run = db.select().from(productionRuns).where(eq(productionRuns.id, runId)).get();

  if (!run || run.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // Project pending decisions from the event log.
  const events = db
    .select()
    .from(productionEvents)
    .where(eq(productionEvents.runId, runId))
    .all()
    .sort((a, b) => a.seq - b.seq);

  const requested = new Map<string, typeof productionEvents.$inferSelect>();
  const resolved = new Set<string>();

  for (const event of events) {
    const payload = event.payload as { decisionId?: string };
    const decisionId = payload.decisionId;
    if (!decisionId) continue;

    if (event.type === "decision_requested") {
      requested.set(decisionId, event);
    }
    if (event.type === "decision_resolved") {
      resolved.add(decisionId);
    }
  }

  // Only pending decisions (requested but not resolved).
  const pendingDecisionIds = [...requested.keys()].filter((id) => !resolved.has(id));
  const decisions = pendingDecisionIds
    .map((id) => {
      const projection = readProductionDecision(
        db,
        { projectId, actor: "user", source: "api", operationId: "read" },
        runId,
        id,
      );
      if (!projection.ok) return null;
      return projection.value.decision;
    })
    .filter(Boolean);

  return NextResponse.json({ decisions });
}

/** Resolve a pending decision. */
export async function POST(request: Request, context: Params) {
  const { projectId, runId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const actorId = await requireActorId();
  if (isResponse(actorId)) return actorId;

  let raw: unknown;
  try {
    raw = await readJsonBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }

  const parsed = ResolveDecisionBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", issues: parsed.error.issues.slice(0, 10) },
      { status: 400 },
    );
  }

  // Don't allow arbitrary userId forgery — the answeredBy must match the
  // authenticated user.
  if (parsed.data.answeredBy !== actorId) {
    return NextResponse.json(
      {
        error: "invalid_transition",
        message: "decision answer identity does not match the authenticated user",
      },
      { status: 403 },
    );
  }

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);

  const resolveInput = {
    runId,
    decisionId: parsed.data.decisionId,
    displayedSnapshotHash: parsed.data.displayedSnapshotHash,
    answer: {
      resolution: parsed.data.resolution,
      payload: parsed.data.payload,
      answeredBy: parsed.data.answeredBy,
      answeredAtMs: Date.now(),
    },
  };

  const result = resolveRunDecision(db, ownerContext, resolveInput, actorId);

  if (!result.ok) {
    return domainFailureResponse(result);
  }

  return NextResponse.json({
    decision: result.value.decision,
    reused: result.reused ?? false,
  });
}

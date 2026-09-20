import {
  listAgentArchiveChunks,
  readAgentArchiveChunk,
  searchAgentArchive,
} from "@/lib/server/agentArchive";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  deleteContextPin,
  listContextPins,
  pinContextMessage,
  unpinContextMessage,
  updateContextPin,
} from "@/lib/server/dataObjects/contextPinCommands";
import {
  type DomainFailure,
  type DomainResult,
  createOperationContext,
} from "@/lib/server/dataObjects/contracts";
import {
  confirmDecisionCandidate,
  deleteConfirmedDecision,
  deleteDecisionCandidate,
  editDecisionCandidate,
  listConfirmedDecisions,
  listDecisionCandidates,
  rejectDecisionCandidate,
} from "@/lib/server/dataObjects/decisionCommands";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_ID_CHARS = 256;
const MAX_DECISION_KEY_CHARS = 256;
const MAX_TITLE_CHARS = 512;
const MAX_DECISION_CONTENT_CHARS = 32_000;
const MAX_ARCHIVE_QUERY_CHARS = 256;
const MAX_ARCHIVE_READ_CHARS = 24_000;
const MAX_ARCHIVE_PAGE_SIZE = 50;
const MAX_DOMAIN_PAGE_SIZE = 100;
const MAX_DOMAIN_OFFSET = 10_000;

const Id = z.string().trim().min(1).max(MAX_ID_CHARS);
const Offset = z.coerce.number().int().min(0).max(MAX_DOMAIN_OFFSET).default(0);
const ArchiveLimit = z.coerce.number().int().min(1).max(MAX_ARCHIVE_PAGE_SIZE).default(20);
const DomainLimit = z.coerce.number().int().min(1).max(MAX_DOMAIN_PAGE_SIZE).default(50);
const Order = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const ArchiveListQuery = z
  .object({
    resource: z.literal("archive"),
    view: z.literal("list").default("list"),
    offset: Offset,
    limit: ArchiveLimit,
  })
  .strict();

const ArchiveSearchQuery = z
  .object({
    resource: z.literal("archive"),
    view: z.literal("search"),
    query: z.string().trim().min(1).max(MAX_ARCHIVE_QUERY_CHARS),
    offset: Offset,
    limit: ArchiveLimit,
  })
  .strict();

const ArchiveReadQuery = z
  .object({
    resource: z.literal("archive"),
    view: z.literal("read"),
    sessionId: Id,
    chunkIndex: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    maxChars: z.coerce.number().int().min(1).max(MAX_ARCHIVE_READ_CHARS).default(12_000),
  })
  .strict();

const CandidateQuery = z
  .object({
    resource: z.literal("candidates"),
    sessionId: Id.optional(),
    statuses: z
      .string()
      .trim()
      .min(1)
      .transform((value) => value.split(","))
      .pipe(
        z
          .array(z.enum(["provisional", "confirmed", "rejected"]))
          .min(1)
          .max(3),
      )
      .optional(),
    offset: Offset,
    limit: DomainLimit,
  })
  .strict();

const DecisionQuery = z
  .object({
    resource: z.literal("decisions"),
    offset: Offset,
    limit: DomainLimit,
  })
  .strict();

const PinQuery = z
  .object({
    resource: z.literal("pins"),
    sessionId: Id,
    episodeId: Id.optional(),
    offset: Offset,
    limit: DomainLimit,
  })
  .strict();

const GetQuery = z.union([
  ArchiveListQuery,
  ArchiveSearchQuery,
  ArchiveReadQuery,
  CandidateQuery,
  DecisionQuery,
  PinQuery,
]);

const ConfirmCandidateBody = z
  .object({
    action: z.literal("candidate_confirm"),
    candidateId: Id,
    conflictResolution: z.literal("keep_both").optional(),
  })
  .strict();

const RejectCandidateBody = z
  .object({ action: z.literal("candidate_reject"), candidateId: Id })
  .strict();

const CreatePinBody = z
  .object({
    action: z.literal("pin_create"),
    sessionId: Id,
    episodeId: Id.optional(),
    messageId: Id,
    order: Order.optional(),
  })
  .strict();

const PostBody = z.discriminatedUnion("action", [
  ConfirmCandidateBody,
  RejectCandidateBody,
  CreatePinBody,
]);

const EditCandidateBody = z
  .object({
    action: z.literal("candidate_edit"),
    candidateId: Id,
    decisionKey: z.string().trim().min(1).max(MAX_DECISION_KEY_CHARS).optional(),
    title: z.string().max(MAX_TITLE_CHARS).optional(),
    content: z.string().trim().min(1).max(MAX_DECISION_CONTENT_CHARS).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.decisionKey !== undefined || value.title !== undefined || value.content !== undefined,
    { message: "candidate_edit requires at least one editable field" },
  );

const UpdatePinBody = z
  .object({
    action: z.literal("pin_update"),
    pinId: Id,
    enabled: z.boolean().optional(),
    order: Order.optional(),
  })
  .strict()
  .refine((value) => value.enabled !== undefined || value.order !== undefined, {
    message: "pin_update requires enabled or order",
  });

const UnpinBody = z
  .object({
    action: z.literal("pin_unpin"),
    sessionId: Id,
    episodeId: Id.optional(),
    messageId: Id,
  })
  .strict();

const PatchBody = z.union([EditCandidateBody, UpdatePinBody, UnpinBody]);

const DeleteBody = z.discriminatedUnion("resource", [
  z.object({ resource: z.literal("candidate"), candidateId: Id }).strict(),
  z.object({ resource: z.literal("decision"), decisionId: Id }).strict(),
  z.object({ resource: z.literal("pin"), pinId: Id }).strict(),
]);

type Params = { params: Promise<{ projectId: string }> };

function queryInput(request: Request): Record<string, string> {
  return Object.fromEntries(new URL(request.url).searchParams.entries());
}

function invalidInput(parsed?: { error: { flatten: () => Record<string, unknown> } }) {
  return NextResponse.json(
    parsed
      ? { error: "invalid_input", fields: parsed.error.flatten() }
      : { error: "invalid_input" },
    { status: 400 },
  );
}

async function readBody(request: Request): Promise<unknown | NextResponse> {
  try {
    return await readJsonBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}

function isResponse(value: unknown): value is NextResponse {
  return value instanceof Response;
}

function operationContext(projectId: string) {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `agent-memory-${crypto.randomUUID()}`,
  });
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

function domainResponse<T>(result: DomainResult<T>, key: string) {
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json({ [key]: result.value, reused: result.reused ?? false });
}

function page<T>(items: T[], offset: number, limit: number) {
  const selected = items.slice(offset, offset + limit);
  const nextOffset = offset + selected.length;
  return {
    items: selected,
    offset,
    limit,
    total: items.length,
    hasMore: nextOffset < items.length,
    nextOffset: nextOffset < items.length ? nextOffset : null,
  };
}

async function requireActorId(): Promise<string | NextResponse> {
  const actorId = await currentUserId();
  return actorId ?? NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

export async function GET(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const raw = queryInput(request);
  if (raw.resource === "archive" && raw.view === undefined) raw.view = "list";
  const parsed = GetQuery.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed);

  const { db } = serverContext();
  const input = parsed.data;
  if (input.resource === "archive") {
    if (input.view === "read") {
      return NextResponse.json({
        chunk: readAgentArchiveChunk(db, {
          projectId,
          sessionId: input.sessionId,
          chunkIndex: input.chunkIndex,
          maxChars: input.maxChars,
        }),
      });
    }
    const archive =
      input.view === "search"
        ? searchAgentArchive(db, {
            projectId,
            query: input.query,
            offset: input.offset,
            limit: input.limit,
          })
        : listAgentArchiveChunks(db, {
            projectId,
            offset: input.offset,
            limit: input.limit,
          });
    return NextResponse.json({ archive });
  }

  const ownerContext = operationContext(projectId);
  if (input.resource === "candidates") {
    const requested = input.offset + input.limit;
    const result = listDecisionCandidates(db, ownerContext, {
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.statuses ? { statuses: input.statuses } : {}),
      limit: requested,
    });
    if (!result.ok) return domainFailureResponse(result);
    return NextResponse.json({ candidates: page(result.value, input.offset, input.limit) });
  }
  if (input.resource === "decisions") {
    const result = listConfirmedDecisions(db, ownerContext);
    if (!result.ok) return domainFailureResponse(result);
    return NextResponse.json({ decisions: page(result.value, input.offset, input.limit) });
  }
  const result = listContextPins(db, ownerContext, {
    sessionId: input.sessionId,
    ...(input.episodeId ? { episodeId: input.episodeId } : {}),
  });
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json({ pins: page(result.value, input.offset, input.limit) });
}

export async function POST(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const actorId = await requireActorId();
  if (isResponse(actorId)) return actorId;
  const raw = await readBody(request);
  if (isResponse(raw)) return raw;
  const parsed = PostBody.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed);

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);
  if (parsed.data.action === "candidate_confirm") {
    return domainResponse(
      confirmDecisionCandidate(db, ownerContext, parsed.data.candidateId, {
        actorId,
        ...(parsed.data.conflictResolution
          ? { conflictResolution: parsed.data.conflictResolution }
          : {}),
      }),
      "confirmation",
    );
  }
  if (parsed.data.action === "candidate_reject") {
    return domainResponse(
      rejectDecisionCandidate(db, ownerContext, parsed.data.candidateId, actorId),
      "candidate",
    );
  }
  return domainResponse(
    pinContextMessage(db, ownerContext, {
      sessionId: parsed.data.sessionId,
      ...(parsed.data.episodeId ? { episodeId: parsed.data.episodeId } : {}),
      messageId: parsed.data.messageId,
      ...(parsed.data.order === undefined ? {} : { order: parsed.data.order }),
    }),
    "pin",
  );
}

export async function PATCH(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const actorId = await requireActorId();
  if (isResponse(actorId)) return actorId;
  const raw = await readBody(request);
  if (isResponse(raw)) return raw;
  const parsed = PatchBody.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed);

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);
  if (parsed.data.action === "candidate_edit") {
    return domainResponse(
      editDecisionCandidate(db, ownerContext, parsed.data.candidateId, actorId, {
        ...(parsed.data.decisionKey === undefined ? {} : { decisionKey: parsed.data.decisionKey }),
        ...(parsed.data.title === undefined ? {} : { title: parsed.data.title }),
        ...(parsed.data.content === undefined ? {} : { content: parsed.data.content }),
      }),
      "candidate",
    );
  }
  if (parsed.data.action === "pin_update") {
    return domainResponse(
      updateContextPin(db, ownerContext, parsed.data.pinId, {
        ...(parsed.data.enabled === undefined ? {} : { enabled: parsed.data.enabled }),
        ...(parsed.data.order === undefined ? {} : { order: parsed.data.order }),
      }),
      "pin",
    );
  }
  return domainResponse(
    unpinContextMessage(db, ownerContext, {
      sessionId: parsed.data.sessionId,
      ...(parsed.data.episodeId ? { episodeId: parsed.data.episodeId } : {}),
      messageId: parsed.data.messageId,
    }),
    "unpin",
  );
}

export async function DELETE(request: Request, context: Params) {
  const { projectId } = await context.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const actorId = await requireActorId();
  if (isResponse(actorId)) return actorId;
  const raw = await readBody(request);
  if (isResponse(raw)) return raw;
  const parsed = DeleteBody.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed);

  const { db } = serverContext();
  const ownerContext = operationContext(projectId);
  if (parsed.data.resource === "candidate") {
    return domainResponse(
      deleteDecisionCandidate(db, ownerContext, parsed.data.candidateId, actorId),
      "deletion",
    );
  }
  if (parsed.data.resource === "decision") {
    return domainResponse(
      deleteConfirmedDecision(db, ownerContext, parsed.data.decisionId, actorId),
      "deletion",
    );
  }
  return domainResponse(deleteContextPin(db, ownerContext, parsed.data.pinId), "deletion");
}

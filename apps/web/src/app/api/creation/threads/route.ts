import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import type { DomainFailure } from "@/lib/server/dataObjects/contracts";
import {
  createCreationThread,
  listCreationThreads,
} from "@/lib/server/dataObjects/creationThreadCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { CreationScopeSelectionSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Creation thread collection API (首页会话式生成与项目选择 D-004/D-005/D-022, T026).
 *
 * The route only parses input, authorizes the caller and forwards to the
 * creation thread commands — no business SQL lives here. Client-supplied
 * `userId`/`scopeId`/`projectId` ownership fields are rejected outright:
 * ownership is always derived from the authenticated session and the scope
 * row is resolved server-side (D-022).
 */

const CreateThreadBodySchema = z
  .object({
    scope: CreationScopeSelectionSchema,
    title: z.string().optional(),
    forkedFromThreadId: z.string().min(1).max(128).optional(),
    // Accepted for contract compatibility / client correlation only. Request
    // identity and idempotent replay are owned by the unified submit API
    // (T-E05-F03-028); this route never dedupes on it.
    requestId: z.string().min(1).max(128).optional(),
  })
  .strict();

const LIST_DEFAULT_LIMIT = 30;
const LIST_MAX_LIMIT = 50;

function domainErrorResponse(result: DomainFailure) {
  const status = result.code === "not_found" ? 404 : result.code === "operation_failed" ? 500 : 400;
  return NextResponse.json({ error: result.code }, { status });
}

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = CreateThreadBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { scope, title, forkedFromThreadId } = parsed.data;
  // D-004/D-022: a project selection must pass the requireProject ownership
  // check BEFORE resolveCreationScope runs — the project scope row is keyed by
  // projectId, so this check is the only barrier between a caller and a
  // foreign project's scope. Deleted, foreign and missing projects are
  // indistinguishable and all read as 404.
  if (scope.kind === "project") {
    const project = await requireProject(scope.projectId);
    if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { db } = serverContext();
  const result = createCreationThread(db, {
    userId,
    selection: scope,
    title,
    forkedFromThreadId,
  });
  if (!result.ok) return domainErrorResponse(result);
  return NextResponse.json({ thread: result.value });
}

export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const limitParam = url.searchParams.get("limit");
  let limit = LIST_DEFAULT_LIMIT;
  if (limitParam !== null) {
    const value = Number(limitParam);
    if (!Number.isSafeInteger(value) || value < 1 || value > LIST_MAX_LIMIT) {
      return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    }
    limit = value;
  }
  const deletedParam = url.searchParams.get("deleted");
  if (deletedParam !== null && deletedParam !== "true" && deletedParam !== "false") {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }

  const { db } = serverContext();
  const result = listCreationThreads(db, {
    userId,
    // Structurally valid but stale cursors keep working as keyset markers; a
    // malformed cursor surfaces as invalid_input from the commands layer → 400.
    cursor: url.searchParams.get("cursor") ?? undefined,
    limit,
    query: url.searchParams.get("query")?.trim() || undefined,
    includeDeleted: deletedParam === "true",
  });
  if (!result.ok) return domainErrorResponse(result);
  return NextResponse.json({ items: result.value.items, nextCursor: result.value.nextCursor });
}

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import type { DomainFailure } from "@/lib/server/dataObjects/contracts";
import {
  getCreationThreadForUser,
  patchCreationThread,
  softDeleteCreationThread,
} from "@/lib/server/dataObjects/creationThreadCommands";
import { listGenerationRequestsForThread } from "@/lib/server/dataObjects/generationRequestCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Single creation thread API (首页会话式生成与项目选择 D-004/D-005/D-022, T026).
 *
 * Threads a caller cannot see read as 404 — cross-user probing learns nothing
 * (统一 404). PATCH is limited to title/favorite/archive: a thread's scope is
 * immutable after creation (D-004) and ownership always comes from the
 * session, so `scopeId`/`projectId`/`userId` in the body are structurally
 * rejected by the strict schema. DELETE only soft-deletes (D-015).
 */

type Params = { params: Promise<{ threadId: string }> };

const PatchThreadBodySchema = z
  .object({
    title: z.string().optional(),
    favorite: z.boolean().optional(),
    archive: z.boolean().optional(),
  })
  .strict();

function domainErrorResponse(result: DomainFailure) {
  const status = result.code === "not_found" ? 404 : result.code === "operation_failed" ? 500 : 400;
  return NextResponse.json({ error: result.code }, { status });
}

export async function GET(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { threadId } = await ctx.params;
  const { db } = serverContext();
  const result = getCreationThreadForUser(db, userId, threadId);
  if (!result.ok) return domainErrorResponse(result);
  // `?requests=1` adds the owner-checked, cursor-stable request summaries the
  // timeline paginates over (C-003: thread detail carries request digests).
  const url = new URL(req.url);
  if (url.searchParams.get("requests") === "1") {
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const limitParam = Number(url.searchParams.get("limit") ?? "40");
    const limit = Number.isSafeInteger(limitParam) ? limitParam : 40;
    const requests = listGenerationRequestsForThread(db, userId, threadId, { cursor, limit });
    if (!requests.ok) return NextResponse.json({ error: requests.kind }, { status: 404 });
    return NextResponse.json({ thread: result.value, requests: requests.page });
  }
  return NextResponse.json({ thread: result.value });
}

export async function PATCH(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = PatchThreadBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { threadId } = await ctx.params;
  const { db } = serverContext();
  const result = patchCreationThread(db, userId, threadId, parsed.data);
  if (!result.ok) return domainErrorResponse(result);
  return NextResponse.json({ thread: result.value });
}

export async function DELETE(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  // NOTE(purge): permanent-deletion preview/commit (`?purge=<token>`) belongs
  // to the asset lifecycle owner (T-E05-F05-030, building on T025's purge
  // preview) and is intentionally NOT wired here — this route soft-deletes
  // only, so referenced media versions stay intact (D-015).
  const { threadId } = await ctx.params;
  const { db } = serverContext();
  const result = softDeleteCreationThread(db, userId, threadId);
  if (!result.ok) return domainErrorResponse(result);
  return NextResponse.json({ deleted: true });
}

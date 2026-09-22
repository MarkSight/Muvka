import type { MarkArtLandDb } from "@markartland/db";
import { creationScopes, creationThreads } from "@markartland/db";
import { type CreationScopeSelection, newId, now } from "@markartland/shared";
import { and, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import { type DomainResult, domainFailure, domainSuccess } from "./contracts.js";

/**
 * Creation thread commands (首页会话式生成与项目选择 D-004/D-005/D-022, T019).
 *
 * Scope ownership rules enforced here:
 * - One private scope per user; one project scope per project. Neither is
 *   ever forged from a client-supplied scopeId/userId — the caller passes the
 *   authenticated userId plus a `CreationScopeSelection` and this file
 *   resolves (or creates) the matching scope row.
 * - A thread's scope is immutable: no exported function updates `scopeId`.
 *   Cross-scope continuation is a NEW thread with `forkedFromThreadId`.
 * - Project Agent transcripts (`agent_sessions`) stay project-bound; these
 *   commands never read or write them.
 */

export type CreationThreadRow = typeof creationThreads.$inferSelect;

export interface CreationThreadDto {
  id: string;
  scopeId: string;
  scopeKind: "private" | "project";
  projectId: string | null;
  title: string;
  titleSource: "auto" | "user";
  forkedFromThreadId: string | null;
  favorite: boolean;
  deletedAt: number;
  lastSubmittedAt: number;
  createdAt: number;
  updatedAt: number;
}

export function toCreationThreadDto(
  thread: CreationThreadRow,
  scope: { kind: string; projectId: string | null },
): CreationThreadDto {
  return {
    id: thread.id,
    scopeId: thread.scopeId,
    scopeKind: scope.kind === "project" ? "project" : "private",
    projectId: scope.projectId,
    title: thread.title,
    titleSource: thread.titleSource === "user" ? "user" : "auto",
    forkedFromThreadId: thread.forkedFromThreadId,
    favorite: thread.favorite,
    deletedAt: thread.deletedAt,
    lastSubmittedAt: thread.lastSubmittedAt,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}

/**
 * Resolve (or lazily create) the creation scope for a user's selection.
 * Authorization is NOT performed here: private selections must come from an
 * authenticated session; project selections must already have passed
 * `requireProject`-equivalent checks upstream.
 */
export function resolveCreationScope(
  db: MarkArtLandDb,
  userId: string,
  selection: CreationScopeSelection,
): DomainResult<{ id: string; kind: "private" | "project"; projectId: string | null }> {
  if (selection.kind === "private") {
    const existing = db
      .select()
      .from(creationScopes)
      .where(and(eq(creationScopes.kind, "private"), eq(creationScopes.ownerUserId, userId)))
      .get();
    if (existing) {
      return domainSuccess({ id: existing.id, kind: "private", projectId: null });
    }
    const id = newId("scs");
    try {
      db.insert(creationScopes)
        .values({ id, kind: "private", ownerUserId: userId, projectId: null, createdAt: now() })
        .run();
    } catch {
      // Concurrent first use: the partial unique index guarantees a single
      // private scope — re-read the winner instead of failing the request.
      const winner = db
        .select()
        .from(creationScopes)
        .where(and(eq(creationScopes.kind, "private"), eq(creationScopes.ownerUserId, userId)))
        .get();
      if (!winner) {
        return domainFailure("operation_failed", "无法创建私人创作作用域", { retryable: true });
      }
      return domainSuccess({ id: winner.id, kind: "private", projectId: null });
    }
    return domainSuccess({ id, kind: "private", projectId: null });
  }

  const projectId = selection.projectId;
  const existing = db
    .select()
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, projectId)))
    .get();
  if (existing) {
    return domainSuccess({ id: existing.id, kind: "project", projectId });
  }
  const project = db.$client
    .prepare("SELECT id, user_id, created_at FROM projects WHERE id = ?")
    .get(projectId) as { id: string; user_id: string; created_at: number } | undefined;
  if (!project) {
    return domainFailure("not_found", "项目不存在", { retryable: false });
  }
  const id = newId("scs");
  try {
    db.insert(creationScopes)
      .values({ id, kind: "project", ownerUserId: project.user_id, projectId, createdAt: now() })
      .run();
  } catch {
    const winner = db
      .select()
      .from(creationScopes)
      .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, projectId)))
      .get();
    if (!winner) {
      return domainFailure("operation_failed", "无法创建项目创作作用域", { retryable: true });
    }
    return domainSuccess({ id: winner.id, kind: "project", projectId });
  }
  return domainSuccess({ id, kind: "project", projectId });
}

export interface CreateCreationThreadInput {
  userId: string;
  selection: CreationScopeSelection;
  title?: string;
  forkedFromThreadId?: string;
}

export function createCreationThread(
  db: MarkArtLandDb,
  input: CreateCreationThreadInput,
): DomainResult<CreationThreadDto> {
  const scope = resolveCreationScope(db, input.userId, input.selection);
  if (!scope.ok) return scope;
  const timestamp = now();
  const id = newId("thr");
  let forkedFromThreadId: string | null = null;
  if (input.forkedFromThreadId) {
    const source = db
      .select()
      .from(creationThreads)
      .where(eq(creationThreads.id, input.forkedFromThreadId))
      .get();
    // Fork sources must be visible to the same user (same owner for private
    // scopes; project threads are gated by the caller's project check).
    if (!source) {
      return domainFailure("invalid_relation", "fork 来源会话不存在");
    }
    const sourceScope = db
      .select()
      .from(creationScopes)
      .where(eq(creationScopes.id, source.scopeId))
      .get();
    if (!sourceScope) {
      return domainFailure("invalid_relation", "fork 来源会话作用域缺失");
    }
    if (sourceScope.kind === "private" && sourceScope.ownerUserId !== input.userId) {
      return domainFailure("not_found", "fork 来源会话不存在");
    }
    forkedFromThreadId = source.id;
  }
  const title = (input.title ?? "").trim().slice(0, 200);
  db.insert(creationThreads)
    .values({
      id,
      scopeId: scope.value.id,
      title,
      titleSource: title ? "user" : "auto",
      forkedFromThreadId,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  return domainSuccess({
    id,
    scopeId: scope.value.id,
    scopeKind: scope.value.kind,
    projectId: scope.value.projectId,
    title,
    titleSource: title ? "user" : "auto",
    forkedFromThreadId,
    favorite: false,
    deletedAt: 0,
    lastSubmittedAt: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
}

export interface ListCreationThreadsInput {
  userId: string;
  cursor?: string;
  limit: number;
  query?: string;
  scopeFilter?: { kind: "private" } | { kind: "project"; projectId: string };
  includeDeleted?: boolean;
}

export interface CreationThreadListPage {
  items: CreationThreadDto[];
  nextCursor: string | null;
}

/** Stable cursor: `<lastSubmittedAt>:<id>`; ordering is lastSubmittedAt desc, id desc. */
export function encodeCreationThreadCursor(
  thread: Pick<CreationThreadRow, "lastSubmittedAt" | "id">,
) {
  return `${thread.lastSubmittedAt}:${thread.id}`;
}

export function decodeCreationThreadCursor(
  cursor: string,
): { lastSubmittedAt: number; id: string } | null {
  const separator = cursor.indexOf(":");
  if (separator <= 0) return null;
  const lastSubmittedAt = Number(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (!Number.isSafeInteger(lastSubmittedAt) || lastSubmittedAt < 0 || !id) return null;
  return { lastSubmittedAt, id };
}

export function listCreationThreads(
  db: MarkArtLandDb,
  input: ListCreationThreadsInput,
): DomainResult<CreationThreadListPage> {
  const limit = Math.min(Math.max(input.limit, 1), 50);
  // The rail lists private AND project threads (D-005): project badges come
  // from the user's own projects, resolved through their project scopes.
  const scopeRows = db
    .select({
      id: creationScopes.id,
      kind: creationScopes.kind,
      projectId: creationScopes.projectId,
    })
    .from(creationScopes)
    .where(
      sql`${creationScopes.kind} = 'private' AND ${creationScopes.ownerUserId} = ${input.userId}
        OR ${creationScopes.kind} = 'project' AND ${creationScopes.projectId} IN (
          SELECT id FROM projects WHERE user_id = ${input.userId} AND deleted_at = 0
        )`,
    )
    .all();
  if (scopeRows.length === 0) {
    return domainSuccess({ items: [], nextCursor: null });
  }
  const filter = input.scopeFilter;
  const visibleScopes = scopeRows.filter((scope) => {
    if (!filter) return true;
    if (filter.kind === "private") return scope.kind === "private";
    return scope.kind === "project" && scope.projectId === filter.projectId;
  });
  if (visibleScopes.length === 0) {
    return domainSuccess({ items: [], nextCursor: null });
  }
  const scopeById = new Map(scopeRows.map((scope) => [scope.id, scope]));
  const conditions = [
    inArray(
      creationThreads.scopeId,
      visibleScopes.map((scope) => scope.id),
    ),
  ];
  if (!input.includeDeleted) conditions.push(eq(creationThreads.deletedAt, 0));
  if (input.query) {
    conditions.push(like(sql`lower(${creationThreads.title})`, `%${input.query.toLowerCase()}%`));
  }
  if (input.cursor) {
    const decoded = decodeCreationThreadCursor(input.cursor);
    if (!decoded) return domainFailure("invalid_input", "非法会话游标");
    const cursorClause = or(
      sql`${creationThreads.lastSubmittedAt} < ${decoded.lastSubmittedAt}`,
      and(
        eq(creationThreads.lastSubmittedAt, decoded.lastSubmittedAt),
        sql`${creationThreads.id} < ${decoded.id}`,
      ),
    );
    if (cursorClause) {
      conditions.push(cursorClause);
    }
  }
  const rows = db
    .select()
    .from(creationThreads)
    .where(and(...conditions))
    .orderBy(desc(creationThreads.lastSubmittedAt), desc(creationThreads.id))
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const lastItem = page[page.length - 1];
  return domainSuccess({
    items: page.map((thread) => {
      const scope = scopeById.get(thread.scopeId);
      return toCreationThreadDto(thread, {
        kind: scope?.kind ?? "private",
        projectId: scope?.projectId ?? null,
      });
    }),
    nextCursor: hasMore && lastItem ? encodeCreationThreadCursor(lastItem) : null,
  });
}

/** Single-thread read with owner check; invisible threads read as not found. */
export function getCreationThreadForUser(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
  options: { includeDeleted?: boolean } = {},
): DomainResult<CreationThreadDto> {
  const thread = db.select().from(creationThreads).where(eq(creationThreads.id, threadId)).get();
  // Soft-deleted threads stay hidden from ordinary reads (D-005); the restore
  // path opts in explicitly.
  if (!thread || (thread.deletedAt !== 0 && !options.includeDeleted)) {
    return domainFailure("not_found", "会话不存在");
  }
  const scope = db.select().from(creationScopes).where(eq(creationScopes.id, thread.scopeId)).get();
  if (!scope) return domainFailure("not_found", "会话不存在");
  if (scope.kind === "private") {
    if (scope.ownerUserId !== userId) return domainFailure("not_found", "会话不存在");
    return domainSuccess(toCreationThreadDto(thread, scope));
  }
  // Project scope: ownership flows through the project's user.
  if (!scope.projectId) return domainFailure("not_found", "会话不存在");
  const project = db.$client
    .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
    .get(scope.projectId) as { user_id: string; deleted_at: number } | undefined;
  if (!project || project.deleted_at !== 0) return domainFailure("not_found", "会话不存在");
  if (project.user_id !== userId) return domainFailure("not_found", "会话不存在");
  return domainSuccess(toCreationThreadDto(thread, scope));
}

export interface PatchCreationThreadInput {
  title?: string;
  favorite?: boolean;
  archive?: boolean;
}

/** PATCH is limited to title/favorite/archive; scopeId/projectId are rejected upstream. */
export function patchCreationThread(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
  patch: PatchCreationThreadInput,
): DomainResult<CreationThreadDto> {
  const current = getCreationThreadForUser(db, userId, threadId, { includeDeleted: true });
  if (!current.ok) return current;
  const updates: Partial<typeof creationThreads.$inferInsert> = { updatedAt: now() };
  if (patch.title !== undefined) {
    const title = patch.title.trim().slice(0, 200);
    updates.title = title;
    // A user-chosen title is authoritative: auto titling must never overwrite it.
    updates.titleSource = "user";
  }
  if (patch.favorite !== undefined) updates.favorite = patch.favorite;
  if (patch.archive !== undefined) updates.deletedAt = patch.archive ? now() : 0;
  db.update(creationThreads).set(updates).where(eq(creationThreads.id, threadId)).run();
  return getCreationThreadForUser(db, userId, threadId, { includeDeleted: true });
}

/** Soft delete only hides the thread; referenced media versions stay intact (D-015). */
export function softDeleteCreationThread(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
): DomainResult<{ deleted: true }> {
  const current = getCreationThreadForUser(db, userId, threadId, { includeDeleted: true });
  if (!current.ok) return current;
  db.update(creationThreads)
    .set({ deletedAt: now(), updatedAt: now() })
    .where(eq(creationThreads.id, threadId))
    .run();
  return domainSuccess({ deleted: true });
}

/** Tokens the composer injects into prompt text; they never make a good title. */
const ASSET_MENTION_TOKEN_RE = /@\[asset:[^\]]+\]/g;
const POSITIONAL_MENTION_TOKEN_RE = /@图\d+/g;
/** Leading markdown header marker ("# 画一只狼" titles as "画一只狼"). */
const MARKDOWN_HEADER_PREFIX_RE = /^\s{0,3}#{1,6}\s+/;
/** A prompt that is only a hex color fragment (e.g. "#94e1") carries no topic. */
const HEX_COLOR_ONLY_RE = /^#[0-9a-f]{3,8}$/i;
/** Pure punctuation/symbols ("。。。", "---") carry no topic either. */
const HAS_WORD_CHARACTER_RE = /[\p{L}\p{N}]/u;

/**
 * Derive a thread's automatic title from the first submitted prompt: strip
 * composer noise (asset mentions, markdown headers), collapse whitespace and
 * cap the length. Returns "" when the prompt carries no usable topic — the
 * thread then stays untitled for the async title generation to fill
 * (creationThreadTitle.ts), with the rail showing an untitled placeholder.
 */
export function deriveAutoTitle(promptText: string): string {
  const cleaned = promptText
    .replace(ASSET_MENTION_TOKEN_RE, " ")
    .replace(POSITIONAL_MENTION_TOKEN_RE, " ")
    .replace(MARKDOWN_HEADER_PREFIX_RE, "")
    .trim()
    .replace(/\s+/g, " ");
  if (!cleaned || !HAS_WORD_CHARACTER_RE.test(cleaned) || HEX_COLOR_ONLY_RE.test(cleaned)) {
    return "";
  }
  return cleaned.slice(0, 80);
}

/** Touch activity + apply the automatic title on first submission. */
export function touchThreadOnSubmission(
  db: MarkArtLandDb,
  threadId: string,
  promptText: string,
  submittedAt: number,
): void {
  const thread = db.select().from(creationThreads).where(eq(creationThreads.id, threadId)).get();
  if (!thread) return;
  const updates: Partial<typeof creationThreads.$inferInsert> = {
    lastSubmittedAt: Math.max(submittedAt, thread.lastSubmittedAt),
    updatedAt: submittedAt,
  };
  if (thread.titleSource === "auto" && !thread.title.trim()) {
    const derived = deriveAutoTitle(promptText);
    if (derived) updates.title = derived;
  }
  db.update(creationThreads).set(updates).where(eq(creationThreads.id, threadId)).run();
}

/** Fork helper for cross-scope continuation (D-004): never mutates the source. */
export function forkCreationThread(
  db: MarkArtLandDb,
  input: CreateCreationThreadInput & { sourceThreadId: string },
): DomainResult<CreationThreadDto> {
  return createCreationThread(db, {
    ...input,
    forkedFromThreadId: input.sourceThreadId,
  });
}

/** Listing helper for tests and tooling: kept minimal to avoid loading transcripts. */
export function countUserCreationThreads(db: MarkArtLandDb, userId: string): number {
  const privateScope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "private"), eq(creationScopes.ownerUserId, userId)))
    .get();
  if (!privateScope) return 0;
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(creationThreads)
    .where(and(eq(creationThreads.scopeId, privateScope.id), eq(creationThreads.deletedAt, 0)))
    .get();
  return row?.count ?? 0;
}

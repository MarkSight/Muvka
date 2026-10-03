/**
 * 创作会话（`creation_threads`）与创作作用域（`creation_scopes`）的命令口：创建、列表、
 * 改标题/收藏/归档与软删除。
 *
 * 设计来源：`docs/designs/2026-09-11-首页会话式生成与项目选择.md`（D-004/D-005/D-022）。
 * 作用域归属：一个用户一个私人作用域，一个项目一个项目作用域；作用域行一律由本文件按
 * 调用方传入的已鉴权 `userId` 与 `CreationScopeSelection` 解析或新建，不拿客户端给的
 * scopeId 直接落库。
 * 隔离：私人作用域只认 `ownerUserId`；项目作用域通过项目所属用户判定；看不见的会话与
 * 作用域一律 `not_found`，不区分「不存在」和「无权」。
 * 不变量：会话的作用域不可变——没有任何导出函数会改 `scopeId`；跨作用域续聊是新建一条带
 * `forkedFromThreadId` 的会话。项目 Agent 转写（`agent_sessions`）始终绑定项目，本文件不读
 * 也不写。被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描，
 * 注释里不得出现调用形态的表写入。
 */

import { createHash } from "node:crypto";
import type { MarkArtLandDb } from "@markartland/db";
import { creationScopes, creationThreads, settings } from "@markartland/db";
import { type CreationScopeSelection, newId, now } from "@markartland/shared";
import { and, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import { type DomainResult, domainFailure, domainSuccess } from "./contracts.js";

/** 会话表的行类型；对外一律转成 {@link CreationThreadDto}。 */
export type CreationThreadRow = typeof creationThreads.$inferSelect;

/** 会话的对外视图：作用域、标题、分叉来源与时间戳。 */
export interface CreationThreadDto {
  id: string;
  /** 所属作用域 id。 */
  scopeId: string;
  /** 由作用域行的 `kind` 归一化而来，只可能是 private / project 两种。 */
  scopeKind: "private" | "project";
  /** 私人作用域恒为 null；项目作用域为所属项目 id。 */
  projectId: string | null;
  title: string;
  /** auto = 自动生成（可被后续自动标题覆盖）；user = 用户改过，自动标题不得覆盖。 */
  titleSource: "auto" | "user";
  /** 跨作用域续聊的来源会话；null = 非分叉会话。 */
  forkedFromThreadId: string | null;
  favorite: boolean;
  /** 0 = 未删除；非 0 为删除时刻（epoch ms）。 */
  deletedAt: number;
  /** 最近一次提交时刻，epoch ms；为 0 表示还没提交过，列表按它排序。 */
  lastSubmittedAt: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * 把会话行投影成 DTO。
 * `kind` 是文本列，函数把除 `project` 之外的取值一律当 private；作用域行缺失时调用方
 * 传 private + null 作为回落。
 */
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
 * 解析用户所选的作用域，缺失时惰性建行。
 *
 * 这里不做授权：私人选择必须来自已鉴权的会话，项目选择必须已在上游通过
 * `requireProject` 一类的校验——本函数只负责「找到或建出对应的作用域行」。
 * 私人作用域按类型 `private` 与 `ownerUserId` 查，项目作用域按类型 `project` 与
 * `projectId` 查；项目不存在返回 `not_found`。
 * 并发：建行撞上部分唯一索引时回读刚建好的那行并返回它，不把请求判为失败；
 * 回读也拿不到才返回可重试的 `operation_failed`。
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
      // 并发首次使用：部分唯一索引保证一人只有一个私人作用域，回读赢家而不是让请求失败。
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

/** {@link createCreationThread} 的入参。 */
export interface CreateCreationThreadInput {
  /** 已鉴权的用户 id；作用域归属由它决定，不从 selection 里取。 */
  userId: string;
  selection: CreationScopeSelection;
  /** 标题；去空白后截断到 200 字，给了就以 `user` 作为标题来源。 */
  title?: string;
  /** 跨作用域续聊的来源会话 id。 */
  forkedFromThreadId?: string;
  /** 同一用户的创建意图键；省略时保留每次新建行为。 */
  requestId?: string;
}

/**
 * 新建一条会话。
 *
 * 作用域先经 {@link resolveCreationScope} 解析（可能顺带建出作用域行），因此私人作用域
 * 是一人一条、项目作用域是一项目一条。
 * 分叉校验：来源会话、作用域及所属未删除项目必须对当前用户可见；不可见按 `not_found`
 * 返回——不泄漏别人的会话是否存在。
 * 标题去空白后截断到 200 字，非空即记为 `user`。返回的 DTO 里 `lastSubmittedAt` 为 0。
 * requestId 存在时，认证用户/请求键派生固定线程身份，settings 只保存不可变创建指纹和线程 ID。
 * 指纹与线程行同一 immediate 事务提交；同键异内容拒绝，原会话删除后保留墓碑不重建。
 */
export function createCreationThread(
  db: MarkArtLandDb,
  input: CreateCreationThreadInput,
): DomainResult<CreationThreadDto> {
  if (input.requestId === undefined) return insertCreationThread(db, input);
  const requestId = input.requestId.trim();
  if (!requestId || requestId.length > 128 || !input.userId) {
    return domainFailure("invalid_input", "非法会话创建请求键");
  }
  const identity = createHash("sha256")
    .update(JSON.stringify([input.userId, requestId]))
    .digest("hex");
  const threadId = `thr_${identity}`;
  const key = `creation.thread.request.${identity}`;
  const payloadHash = createHash("sha256")
    .update(
      JSON.stringify({
        selection:
          input.selection.kind === "private"
            ? { kind: "private" }
            : { kind: "project", projectId: input.selection.projectId },
        title: (input.title ?? "").trim().slice(0, 200),
        forkedFromThreadId: input.forkedFromThreadId ?? null,
      }),
    )
    .digest("hex");
  try {
    return db.$client
      .transaction(() => {
        const previous = db.select().from(settings).where(eq(settings.key, key)).get();
        if (previous) {
          const record = JSON.parse(previous.value) as { threadId?: string; payloadHash?: string };
          if (record.threadId !== threadId || record.payloadHash !== payloadHash) {
            return domainFailure("version_conflict", "会话创建请求键已绑定其他内容");
          }
          // 指纹与线程身份不可变；标题、收藏或提交后的当前视图可变。墓碑保留，删除不重建。
          const replay = getCreationThreadForUser(db, input.userId, threadId);
          return replay.ok ? domainSuccess(replay.value, [], { reused: true }) : replay;
        }
        const created = insertCreationThread(db, input, threadId);
        if (!created.ok) return created;
        db.insert(settings)
          .values({ key, value: JSON.stringify({ threadId, payloadHash }) })
          .run();
        return created;
      })
      .immediate();
  } catch {
    return domainFailure("operation_failed", "无法创建创作会话", { retryable: true });
  }
}

/** 线程行与幂等指纹在调用方事务中一起提交；无键调用仍生成随机 ID。 */
function insertCreationThread(
  db: MarkArtLandDb,
  input: CreateCreationThreadInput,
  id = newId("thr"),
): DomainResult<CreationThreadDto> {
  if (input.selection.kind === "project") {
    const project = db.$client
      .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
      .get(input.selection.projectId) as { user_id: string; deleted_at: number } | undefined;
    if (!project || project.user_id !== input.userId || project.deleted_at !== 0) {
      return domainFailure("not_found", "项目不存在");
    }
  }
  const scope = resolveCreationScope(db, input.userId, input.selection);
  if (!scope.ok) return scope;
  const timestamp = now();
  let forkedFromThreadId: string | null = null;
  if (input.forkedFromThreadId) {
    const source = db
      .select()
      .from(creationThreads)
      .where(eq(creationThreads.id, input.forkedFromThreadId))
      .get();
    // 缺失关系保留原错误口径；真实行随后经共享读取 owner 核验私人/项目归属。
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
    const visibleSource = getCreationThreadForUser(db, input.userId, source.id);
    if (!visibleSource.ok) return visibleSource;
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

/** {@link listCreationThreads} 的入参。 */
export interface ListCreationThreadsInput {
  /** 已鉴权的用户 id；可见作用域由它决定。 */
  userId: string;
  /** 上一页返回的游标；非法游标返回 `invalid_input`。 */
  cursor?: string;
  /** 期望条数；会被夹到 1～50，实际返回条数 = min(limit, 剩余)。 */
  limit: number;
  /** 标题子串过滤，大小写不敏感（走 `lower()` 比较）。 */
  query?: string;
  /** 只看某一类作用域的会话；省略则私人 + 自己有权的项目会话都列。 */
  scopeFilter?: { kind: "private" } | { kind: "project"; projectId: string };
  /** 是否包含回收站里的会话；缺省不包含。 */
  includeDeleted?: boolean;
}

/** 一页会话；`nextCursor` 为 null 表示没有下一页。 */
export interface CreationThreadListPage {
  items: CreationThreadDto[];
  nextCursor: string | null;
}

/** 游标格式 `<lastSubmittedAt>:<id>`，与排序键（lastSubmittedAt 降序、id 降序）一一对应。 */
export function encodeCreationThreadCursor(
  thread: Pick<CreationThreadRow, "lastSubmittedAt" | "id">,
) {
  return `${thread.lastSubmittedAt}:${thread.id}`;
}

/**
 * 解析游标；格式非法返回 `null`（调用方转成 `invalid_input`）。
 * 分隔符必须在第 0 位之后，时间戳必须是非负安全整数，id 不能为空。
 */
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

/**
 * 列出当前用户可见的会话，按最近提交时间倒序（同刻按 id 倒序）分页。
 *
 * 可见范围：自己的私人作用域 + 自己名下未删除项目的项目作用域；两类作用域都为空时直接
 * 返回空页，不再查会话表。
 * 分页游标比较的是 `(lastSubmittedAt, id)` 元组，多取一条来判断还有没有下一页。
 */
export function listCreationThreads(
  db: MarkArtLandDb,
  input: ListCreationThreadsInput,
): DomainResult<CreationThreadListPage> {
  const limit = Math.min(Math.max(input.limit, 1), 50);
  // 创建台会话栏同时列私人会话与项目会话（D-005）：项目会话来自用户名下自己的项目，
  // 通过项目的创作作用域接进来。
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

/** 单条会话读取，带归属校验；看不见的会话一律按 `not_found` 返回。 */
export function getCreationThreadForUser(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
  options: { includeDeleted?: boolean } = {},
): DomainResult<CreationThreadDto> {
  const thread = db.select().from(creationThreads).where(eq(creationThreads.id, threadId)).get();
  // 软删除的会话对普通读取不可见（D-005）；恢复路径显式带上 includeDeleted。
  if (!thread || (thread.deletedAt !== 0 && !options.includeDeleted)) {
    return domainFailure("not_found", "会话不存在");
  }
  const scope = db.select().from(creationScopes).where(eq(creationScopes.id, thread.scopeId)).get();
  if (!scope) return domainFailure("not_found", "会话不存在");
  if (scope.kind === "private") {
    if (scope.ownerUserId !== userId) return domainFailure("not_found", "会话不存在");
    return domainSuccess(toCreationThreadDto(thread, scope));
  }
  // 项目作用域：归属沿项目所属用户判定；项目被删或不属于该用户都按不存在处理。
  if (!scope.projectId) return domainFailure("not_found", "会话不存在");
  const project = db.$client
    .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
    .get(scope.projectId) as { user_id: string; deleted_at: number } | undefined;
  if (!project || project.deleted_at !== 0) return domainFailure("not_found", "会话不存在");
  if (project.user_id !== userId) return domainFailure("not_found", "会话不存在");
  return domainSuccess(toCreationThreadDto(thread, scope));
}

/** {@link patchCreationThread} 的补丁；`archive` 为 true 走软删除，false 从回收站恢复。 */
export interface PatchCreationThreadInput {
  title?: string;
  favorite?: boolean;
  archive?: boolean;
}

/**
 * 改标题、收藏或归档（软删除）一条会话。
 *
 * 只能改这三项：`scopeId`/`projectId` 不在补丁里，上游也拒绝它们。
 * 读会话时带 `includeDeleted: true`，因此归档过的会话也能改；返回值是更新后的最新行。
 * 改标题会把 `titleSource` 置为 `user`，自动标题此后不得覆盖。
 */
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
    // 用户手写的标题是权威来源，自动标题不得覆盖。
    updates.titleSource = "user";
  }
  if (patch.favorite !== undefined) updates.favorite = patch.favorite;
  if (patch.archive !== undefined) updates.deletedAt = patch.archive ? now() : 0;
  db.update(creationThreads).set(updates).where(eq(creationThreads.id, threadId)).run();
  return getCreationThreadForUser(db, userId, threadId, { includeDeleted: true });
}

/** 软删除只把会话从列表里藏起来；它引用的媒体版本保持原样（D-015）。 */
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

/** 输入框注入的引用标记；它们只是上下文线索，做标题没有意义，先替换成空格。 */
const ASSET_MENTION_TOKEN_RE = /@\[asset:[^\]]+\]/g;
const POSITIONAL_MENTION_TOKEN_RE = /@图\d+/g;
/** 行首的 markdown 标题标记（「# 画一只狼」应取「画一只狼」做标题）。 */
const MARKDOWN_HEADER_PREFIX_RE = /^\s{0,3}#{1,6}\s+/;
/** 整条输入只是十六进制色值片段（如「#94e1」）时不构成主题。 */
const HEX_COLOR_ONLY_RE = /^#[0-9a-f]{3,8}$/i;
/** 纯标点或符号（「。。。」「---」）同样没有主题，靠是否含字母/数字判断。 */
const HAS_WORD_CHARACTER_RE = /[\p{L}\p{N}]/u;

/**
 * 从首次提交的提示词推导会话的自动标题：去掉输入框噪音（引用标记、markdown 标题标记）、
 * 折叠空白、截断到 80 字。
 *
 * 没有可用主题时返回空串，会话保持无标题，交给异步标题生成（`creationThreadTitle.ts`）去填，
 * 列表期间显示无标题占位。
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

/**
 * 提交时刷新会话活跃度，并在首次提交时补上自动标题。
 *
 * `lastSubmittedAt` 取传入时刻与现有值的较大者，乱序提交不会让时间倒流；
 * 只在 `titleSource === 'auto'` 且标题为空时才填自动标题，用户改过的标题不动。
 * 会话不存在时静默返回，调用方（提交路径）不需要为此处理错误。
 */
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

/** 跨作用域续聊的入口（D-004）：新建一条会话并记录来源，绝不改来源会话。 */
export function forkCreationThread(
  db: MarkArtLandDb,
  input: CreateCreationThreadInput & { sourceThreadId: string },
): DomainResult<CreationThreadDto> {
  return createCreationThread(db, {
    ...input,
    forkedFromThreadId: input.sourceThreadId,
  });
}

/**
 * 数该用户私人作用域下未删除的会话数，供测试与工具使用；刻意保持轻量，不读转写。
 * 没有私人作用域时返回 0（不建行）。
 */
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

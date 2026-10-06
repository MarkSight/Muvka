/**
 * Agent 记忆面板的服务端入口：会话归档检索、决策候选、已确认决策、上下文钉（pin）四类资源。
 *
 * 数据通道：`agentArchive` / `decisionCommands` / `contextPinCommands` 三个 owner → 本路由 →
 * AgentMemory 面板。
 * 隔离：每个 handler 先过 `requireProject`（项目不存在、不属于当前用户、已进回收站一律 404），
 * 写操作再取 {@link currentUserId} 记进决策命令的 actorId。
 * 边界：本文件只做参数校验、错误码映射与分页包装，正文、元数据和状态迁移都在各自的 owner 里。
 * 不变量：
 *   1. query 的每个分支都 `.strict()`，拼错的参数直接 400，不会被静默忽略；
 *   2. 领域失败原样透出 `DomainFailure.code`，HTTP 状态统一交给 `domainErrorStatus`；
 *   3. 成功响应恒为 `{ <资源名>: 值, reused }`（`reused` 缺省 false），列表一律包成分页对象。
 */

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

/** 单次请求体上限，单位字节（256 KiB）：记忆面板的 body 最多是一条候选编辑，远小于变更接口的 32 MiB。 */
const MAX_BODY_BYTES = 256 * 1024;
/** id 类字段的字符数上限，挡掉超长主键带来的无谓查询开销。 */
const MAX_ID_CHARS = 256;
/** 决策 key 的字符数上限。 */
const MAX_DECISION_KEY_CHARS = 256;
/** 决策标题的字符数上限。 */
const MAX_TITLE_CHARS = 512;
/** 单条决策正文的字符数上限（32 000 字符），与记忆写入的文本规模同量级。 */
const MAX_DECISION_CONTENT_CHARS = 32_000;
/** 归档搜索词的字符数上限。 */
const MAX_ARCHIVE_QUERY_CHARS = 256;
/** 单次归档正文读取的字符数上限（24 000，按 UTF-16 码元计），与 `agentArchive` 的读取上限一致。 */
const MAX_ARCHIVE_READ_CHARS = 24_000;
/** 归档分页上限，与 `agentArchive` 的页大小上限一致；归档是全文检索，页开太大会把整库读进内存。 */
const MAX_ARCHIVE_PAGE_SIZE = 50;
/** 决策与钉的分页上限。 */
const MAX_DOMAIN_PAGE_SIZE = 100;
/** 分页 offset 上限，避免用超大 offset 反复扫表。 */
const MAX_DOMAIN_OFFSET = 10_000;

/** `contextPinCommands` 在会话行缺失时返回的文案；pins 读取靠它与项目 / 剧集缺失区分。 */
const SESSION_NOT_FOUND_MESSAGE = "Agent session not found";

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
    offsetChars: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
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

/**
 * 编辑候选：`decisionKey`/`title`/`content` 至少给一个，否则 `.refine` 判 400。
 * 三者都可选是为了区分「不改」与「改成空」：`title` 允许空串（清标题），`content` 不允许。
 */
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

/** 改钉：`enabled` 与 `order` 至少给一个，两个都不给会被 `.refine` 拒成 400。 */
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

/** query 全部按字符串读入；`resource` 决定走哪个分支，其余字段由各分支自己的 schema 管。 */
function queryInput(request: Request): Record<string, string> {
  return Object.fromEntries(new URL(request.url).searchParams.entries());
}

/** 参数校验失败的统一响应：400 `invalid_input`，有 zod 结果时附 `fields` 摘要。 */
function invalidInput(parsed?: { error: { flatten: () => Record<string, unknown> } }) {
  return NextResponse.json(
    parsed
      ? { error: "invalid_input", fields: parsed.error.flatten() }
      : { error: "invalid_input" },
    { status: 400 },
  );
}

/**
 * 有界读取 JSON body（`MAX_BODY_BYTES`）。
 * body 不合法或超限时把 `RequestBodyError` 翻成它自带的 code 与状态（400/413），其余异常照抛。
 */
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

/** 区分「拿到了响应」与「拿到了值」，供 early return 后的类型收窄用。 */
function isResponse(value: unknown): value is NextResponse {
  return value instanceof Response;
}

/**
 * 组装领域层的操作上下文：actor 恒为 `user`（记忆面板只有人工操作），source 为 `api`，
 * operationId 每次新生成——审计按它把一次请求引发的多条写入串起来。
 */
function operationContext(projectId: string) {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `agent-memory-${crypto.randomUUID()}`,
  });
}

/**
 * 领域失败 → HTTP：body 为 `{error: code, message, retryable, details?}`，状态码由
 * `domainErrorStatus` 决定；`details` 只在 owner 提供时出现（如确认冲突时的 `DecisionConflict`）。
 */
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

/** 领域成功 → HTTP：`{ <key>: 值, reused }`，`reused` 是 owner 的幂等命中标志，缺省 false。 */
function domainResponse<T>(result: DomainResult<T>, key: string) {
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json({ [key]: result.value, reused: result.reused ?? false });
}

/**
 * 内存分页：owner 一次取回全量后由这里切片。
 *
 * `nextOffset` 为 null 表示没有下一页；不能只看 `items.length === limit`——最后一页刚好填满时
 * 那条件也成立。`total` 是全量条数，不是本页条数。
 */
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

/**
 * 取当前登录用户 id；未登录返回 401 `unauthorized`。
 * `requireProject` 通过时其实已经登录，这里再查一次是为了把 actorId 传给决策命令记审计。
 */
async function requireActorId(): Promise<string | NextResponse> {
  const actorId = await currentUserId();
  return actorId ?? NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

/**
 * 读四类资源之一：会话归档、决策候选、已确认决策、上下文钉。
 *
 * 鉴权与隔离：`requireProject`；只读路径不再查当前用户。资源一律按 `projectId` 过滤，跨项目的 id
 * 表现为 404 或空列表。
 * 输入：query 由 `GetQuery` 校验，`archive` 的 `view` 取 `list`/`search`/`read`，其余为
 * `candidates`/`decisions`/`pins`。
 * 成功：`{chunk}`、`{archive}`，或 `{candidates|decisions|pins: <分页对象>}`。
 * 错误：项目不可见 404 `not_found`；query 不合法 400 `invalid_input`（带 `fields`）；owner 失败按
 * `domainErrorStatus` 映射状态并原样返回 `code`。
 * 副作用：无，纯读；归档检索不写任何行。
 */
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
          offsetChars: input.offsetChars,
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
  if (!result.ok) {
    // 新会话的会话行在首轮落库前不存在，面板此时读钉属正常时序：按「还没有钉」返回空页。
    // 只放行 owner 的会话缺失失败；项目、剧集缺失等其他 not_found 仍是 404。
    if (result.code === "not_found" && result.message === SESSION_NOT_FOUND_MESSAGE) {
      return NextResponse.json({ pins: page([], input.offset, input.limit) });
    }
    return domainFailureResponse(result);
  }
  return NextResponse.json({ pins: page(result.value, input.offset, input.limit) });
}

/**
 * 确认或驳回决策候选，以及新建一条上下文钉。
 *
 * 鉴权与隔离：`requireProject` + `currentUserId`（401 `unauthorized`）；候选与钉都按 `projectId`
 * 校验归属，别的项目里的 id 等同于不存在。
 * 输入：body 为 `PostBody` 判别联合，`action` 取 `candidate_confirm`、`candidate_reject`、
 * `pin_create`。
 * 成功：`{confirmation}`、`{candidate}` 或 `{pin}`，各自带 `reused`。
 * 错误：body 不合法 400 `invalid_input`（带 `fields`）；其余为 owner 的领域码（如确认冲突 409
 * `version_conflict`）。
 * 副作用与幂等：确认候选在一个事务里写确认决策行并翻候选状态，重复确认同一候选 `reused: true`；
 * 钉消息的去重键是「作用域 + 消息 id」，重复钉复原有行并套用传入的 `order`。
 */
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

/**
 * 改已有的记忆对象：编辑候选、改钉的启用状态与顺序、停用一个钉。
 *
 * 鉴权与隔离：与 POST 相同；跨项目的 id 一律按不存在处理。
 * 输入：`PatchBody` 联合，`action` 取 `candidate_edit`、`pin_update`、`pin_unpin`。
 * 成功：`{candidate}`、`{pin}` 或 `{unpin}`，各自带 `reused`。
 * 错误：编辑已确认或已驳回的候选是 409 `invalid_transition`，读取后被并发改动是 409
 * `version_conflict`；其余为 owner 的领域码。
 * 副作用与幂等：编辑候选刷 `updatedAt`；改钉写钉行，值没变时 `reused: true` 不写库；
 * 停用不存在的钉是幂等成功。
 */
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

/**
 * 硬删除记忆对象：候选、已确认决策或钉，都不可恢复。
 *
 * 鉴权与隔离：与 POST 相同；`DeleteBody` 的 `resource` 取 `candidate`、`decision`、`pin`。
 * 成功：`{deletion: {count}}`；钉删除返回 `{deletion: {deleted, id}}`。
 * 错误：目标不存在时按幂等成功返回 `count: 0` / `deleted: false`，不报 404；其余为 owner 的领域码。
 * 副作用：已确认决策的删除与小说记忆共用一套删除路径；钉删除立刻对同作用域的所有读生效。
 */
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

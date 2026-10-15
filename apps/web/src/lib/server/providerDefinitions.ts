/**
 * 「这个用户实际能看到哪些 provider 定义」的唯一 owner（D-005）。
 *
 * 在这个文件之前，运行时的每个消费方都直接读 `BUILTIN_PROVIDERS`，用户自己登记的连接对模型目录、
 * 默认解析、调度器和 worker 都是不可见的。现在这个问题只在这里回答，新增一种 provider 定义不需要
 * 在核心路由或 worker 里加任何品牌分支。
 *
 * 内置定义仍是内置 id 的真源：个人定义的 id 必须带 `personal_` 前缀，查表也先查内置列表，
 * 所以个人定义永远不能遮蔽内置定义。
 * `ownerId` 必须是内部可信身份（已鉴权用户，或任务所属项目的 owner），绝不能取自请求体。
 * ownerId 为 null 时只返回内置定义，等同于系统层的视角。
 */
import {
  type DbTransaction,
  type MarkArtLandDb,
  personalProviderDefinitions,
} from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  CONNECTION_KINDS,
  type ConnectionKind,
  type ProviderDef,
  ProviderDefSchema,
  connectionKindsForDefinition,
  isPersonalProviderId,
  transportAllowsKind,
  withPersonalProviderEndpointDefaults,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";

/** 定义来自哪里：内置，还是用户个人登记。 */
export type ProviderDefinitionOrigin = "builtin" | "personal";

/** 可见定义及其来源元数据：内置定义，或某个用户的个人行。 */
export interface VisibleProviderDefinition {
  def: ProviderDef;
  origin: ProviderDefinitionOrigin;
  /** 个人定义所在行的 id；内置定义是 null。 */
  personalDefinitionId: string | null;
  /** 个人行的乐观锁修订号；内置定义是 null。 */
  revision: number | null;
  /** 定义创建时用的记录 id；内置定义是 null。 */
  requestId: string | null;
}

interface PersonalRow {
  id: string;
  definition: unknown;
  capabilities: unknown;
  revision: number;
  requestId: string;
  userId: string;
}

/**
 * 把存的 JSON 还原成 `ProviderDef`。不满足封闭 schema 的行直接丢弃而不是修补：半合法的定义会在
 * 很久之后的生成调用里以误导性的错误暴露出来。
 *
 * 即便调用方的 SQL 已经按用户过滤，这里仍再比一次 `ownerId`，防止将来某个查询写漏了把别人的定义
 * 带进目录。
 */
function parsePersonalRow(row: PersonalRow, ownerId: string): ProviderDef | null {
  if (row.userId !== ownerId) return null;
  const parsed = ProviderDefSchema.safeParse(row.definition);
  if (!parsed.success) return null;
  if (parsed.data.id !== row.id) return null;
  const fallbackKind = CONNECTION_KINDS.find(
    (kind) => Array.isArray(row.capabilities) && row.capabilities.includes(kind),
  );
  return withPersonalProviderEndpointDefaults(parsed.data, fallbackKind);
}

/**
 * `ownerId` 拥有的个人定义行，按存储顺序返回（无显式 ORDER BY）。
 * 只包含能通过 schema 校验、且行 id 与定义内 id 一致的行。
 */
export function personalProviderDefinitionRows(
  db: MarkArtLandDb | DbTransaction,
  ownerId: string,
): VisibleProviderDefinition[] {
  const rows = db
    .select({
      id: personalProviderDefinitions.id,
      userId: personalProviderDefinitions.userId,
      definition: personalProviderDefinitions.definition,
      capabilities: personalProviderDefinitions.capabilities,
      revision: personalProviderDefinitions.revision,
      requestId: personalProviderDefinitions.requestId,
    })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.userId, ownerId))
    .all();
  const out: VisibleProviderDefinition[] = [];
  for (const row of rows) {
    const def = parsePersonalRow(row, ownerId);
    if (!def) continue;
    out.push({
      def,
      origin: "personal",
      personalDefinitionId: row.id,
      revision: row.revision,
      requestId: row.requestId,
    });
  }
  return out;
}

/**
 * 内置定义 + 该用户自己的定义，按这个顺序。内置在前，所以 id 撞车时永远不会解析到个人行；
 * 同一个 id 也不会出现两次。
 */
export function visibleProviderDefinitions(
  db: MarkArtLandDb | DbTransaction,
  ownerId: string | null,
): ProviderDef[] {
  return visibleProviderDefinitionEntries(db, ownerId).map((entry) => entry.def);
}

/**
 * 与 {@link visibleProviderDefinitions} 同一份列表，另带设置页和编辑冲突检查需要的元数据
 * （origin / revision / requestId）。
 */
export function visibleProviderDefinitionEntries(
  db: MarkArtLandDb | DbTransaction,
  ownerId: string | null,
): VisibleProviderDefinition[] {
  const entries: VisibleProviderDefinition[] = BUILTIN_PROVIDERS.map((def) => ({
    def,
    origin: "builtin" as const,
    personalDefinitionId: null,
    revision: null,
    requestId: null,
  }));
  if (!ownerId) return entries;
  const taken = new Set(entries.map((entry) => entry.def.id));
  for (const entry of personalProviderDefinitionRows(db, ownerId)) {
    if (taken.has(entry.def.id)) continue;
    taken.add(entry.def.id);
    entries.push(entry);
  }
  return entries;
}

/**
 * 按 id 精确查找内置定义或用户自己的定义。
 *
 * 找不到就返回 null，绝不返回另一个 provider，让调用方以稳定的「不可用」错误失败，
 * 而不是悄悄跑在别人的连接上。
 */
export function findVisibleProviderDefinition(
  db: MarkArtLandDb,
  ownerId: string | null,
  providerId: string,
): ProviderDef | null {
  const builtin = BUILTIN_PROVIDERS.find((def) => def.id === providerId);
  if (builtin) return builtin;
  // 格式不合法的 id 不可能命中我们生成过的行，先在库里查之前就拒绝——结果与「别人的 id」一致。
  if (!isPersonalProviderId(providerId)) return null;
  if (!ownerId) return null;
  const entry = visibleProviderDefinitionEntries(db, ownerId).find(
    (candidate) => candidate.def.id === providerId,
  );
  return entry?.def ?? null;
}

/**
 * 定义一个结构在缓存 key 里的稳定标识（D-007）：个人定义取修订号，内置定义取声明里的 id + version。
 * 改了定义的模型之后，不能再读到旧的发现清单。
 */
export function providerDefinitionRevisionToken(
  db: MarkArtLandDb,
  providerId: string,
  ownerId: string | null,
): string {
  if (ownerId) {
    const row = db
      .select({
        revision: personalProviderDefinitions.revision,
        id: personalProviderDefinitions.id,
      })
      .from(personalProviderDefinitions)
      .where(
        and(
          eq(personalProviderDefinitions.id, providerId),
          eq(personalProviderDefinitions.userId, ownerId),
        ),
      )
      .get();
    if (row) return `${row.id}@${row.revision}`;
  }
  const builtin = BUILTIN_PROVIDERS.find((def) => def.id === providerId);
  return builtin ? `${builtin.id}@${builtin.version}` : `${providerId}@0`;
}

/**
 * 定义实际提供的 kind，取自连接已声明的能力。定义可以先声明能力、后补模型（合法草稿），
 * 这种 kind 这里就什么也不提供——分类视图里的「待添加模型」来自声明列表，不是这个函数。
 */
export function offeredKinds(def: ProviderDef): ConnectionKind[] {
  return connectionKindsForDefinition(def);
}

/** 某个精确的 providerId/modelName 是否被可见定义声明为该 kind（含传输方式是否支持该 kind）。 */
export function visibleDefinitionDeclaresModel(
  defs: readonly ProviderDef[],
  providerId: string,
  kind: ConnectionKind,
  modelName: string,
): boolean {
  const def = defs.find((candidate) => candidate.id === providerId);
  if (!def) return false;
  return def.models.some(
    (model) =>
      model.kind === kind &&
      model.modelName === modelName &&
      transportAllowsKind(model.transport ?? def.transport, kind),
  );
}

/* ── 稳定且脱敏的诊断（D-005） ──────────────────────────────────────────── */

/** 解析失败的稳定原因码；调用方用它选错误响应，不要解析 message。 */
export type ProviderResolutionFailureCode =
  | "unknown_provider"
  | "model_not_available"
  | "connection_not_enabled"
  | "kind_not_supported"
  | "invalid_internal_owner";

/**
 * 可以安全记日志、也可以安全展示的解析失败：只带用户范围、provider id、模型名、失败的层与稳定
 * code，绝不带凭证、完整请求体或含凭证的 URL。
 */
export class ProviderResolutionError extends Error {
  /** 只接收已脱敏的结构化字段，避免调用方顺手把整个请求塞进来。 */
  constructor(
    readonly code: ProviderResolutionFailureCode,
    readonly layer: string,
    readonly detail: {
      ownerId: string | null;
      providerId: string | null;
      modelName: string | null;
      kind: ConnectionKind | null;
    },
    message?: string,
  ) {
    super(message ?? code);
  }

  /** 结构化的脱敏日志行，写服务端日志/stderr 用。 */
  toLogRecord(): Record<string, string | null> {
    return {
      code: this.code,
      source: "providerDefinitions",
      layer: this.layer,
      ownerScope: this.detail.ownerId ? "user" : "system",
      providerId: this.detail.providerId,
      modelName: this.detail.modelName,
      kind: this.detail.kind,
    };
  }
}

/**
 * 校验从内部边界（路由的会话、任务所属项目行）传进来的 owner id。空白或非字符串是编程错误而不是
 * 用户错误，所以直接抛错，不降级到系统层——静默降级会让用户的生成跑在官方连接上。
 */
export function assertInternalOwnerId(ownerId: string | null | undefined): string | null {
  if (ownerId === null || ownerId === undefined) return null;
  if (typeof ownerId !== "string" || !ownerId.trim()) {
    throw new ProviderResolutionError(
      "invalid_internal_owner",
      "assertInternalOwnerId",
      { ownerId: null, providerId: null, modelName: null, kind: null },
      "ownerId must be a non-blank internally trusted id, or null for the system tier",
    );
  }
  return ownerId;
}

/**
 * 用户显式选定的「每类模型的默认来源」唯一 owner（D-004）：选哪个模型、来自哪个 provider、
 * 按哪一层解析（个人连接还是共享的官方系统连接）。
 *
 * 数据通道：设置页写入 → `settings` 表的一行（key 为 `personal_model_defaults:<userId>`）
 * → 本模块的 `ownerDefaultModelSource` → 生成、重试、后台恢复与侧栏状态灯共用的解析链
 * （`llm.ts` / `defaultModels.ts`）。
 * 不变量：显式默认一旦存在就优先于全局链，且它的连接失效时必须报 `connection_unavailable`，
 *   不得静默回退到付费的官方源。`unavailable` 为 true 的条目调用方必须失败。
 * 边界：只存选择，不存凭证；凭证在 provider 配置行里，由 `providerConfigResolution` 分层。
 */
import { type DbTransaction, type MarkArtLandDb, settings } from "@markartland/db";
import {
  type ModelKind,
  type ProviderConfig,
  ProviderConfigSchema,
  type ProviderDef,
  isPersonalProviderId,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { encodeModelRef, parseModelRef } from "./modelRef";
import { type ProviderConfigTier, configRowForScope } from "./providerConfigResolution";
import { findVisibleProviderDefinition } from "./providerDefinitions";

/** 默认来源的作用域层：`user` 是用户自己的连接，`system` 是共享的官方连接。 */
export const PersonalModelScope = z.enum(["user", "system"]);
export type PersonalModelScope = z.infer<typeof PersonalModelScope>;

/** 一条显式默认：哪个 provider 的哪个模型、属于哪一层；`strict` 拒绝多余字段。 */
const PersonalModelDefault = z
  .object({
    providerId: z.string().min(1).max(128),
    modelName: z.string().min(1).max(256),
    scope: PersonalModelScope,
  })
  .strict();
/** 一条显式默认：哪个 provider 的哪个模型、属于哪一层。 */
export type PersonalModelDefault = z.infer<typeof PersonalModelDefault>;

/** 一个用户的四条默认（按 kind）；`strict` 拒绝多余字段，避免把脏数据写回。 */
const DefaultsByKind = z
  .object({
    text: PersonalModelDefault.optional(),
    image: PersonalModelDefault.optional(),
    video: PersonalModelDefault.optional(),
    tts: PersonalModelDefault.optional(),
  })
  .strict();

const SETTINGS_PREFIX = "personal_model_defaults:";
const KINDS = ["text", "image", "video", "tts"] as const;

/** 一个用户的默认选择整行存一条 settings：投影到该用户的专属 key。 */
function settingsKey(userId: string): string {
  return `${SETTINGS_PREFIX}${userId}`;
}

/**
 * 读一个用户的全部默认选择。
 *
 * 行不存在返回空对象；行内容不满足 schema（被改坏、旧版本残留）也返回空对象，按「没有显式默认」
 * 处理并走全局链——调用方不要把它当成「用户清空过」。
 */
function readDefaults(
  db: MarkArtLandDb | DbTransaction,
  userId: string,
): Partial<Record<ModelKind, PersonalModelDefault>> {
  const row = db
    .select()
    .from(settings)
    .where(eq(settings.key, settingsKey(userId)))
    .get();
  if (!row) return {};
  try {
    return DefaultsByKind.parse(JSON.parse(row.value));
  } catch {
    return {};
  }
}

/** 覆盖写一个用户的默认选择整行（`settings.key` 是主键）。 */
function writeDefaults(
  db: MarkArtLandDb,
  userId: string,
  defaults: Partial<Record<ModelKind, PersonalModelDefault>>,
): void {
  const value = JSON.stringify(defaults);
  db.insert(settings)
    .values({ key: settingsKey(userId), value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
}

/** 读一个用户某类模型的显式默认；没存过返回 null（调用方继续走全局链）。 */
export function personalDefaultForKind(
  db: MarkArtLandDb,
  userId: string,
  kind: ModelKind,
): PersonalModelDefault | null {
  return readDefaults(db, userId)[kind] ?? null;
}

/** 一个（可能是手工登记的）模型名在定义里声明了哪些 kind。 */
function declaredKindsFor(def: ProviderDef, modelName: string): Set<ModelKind> {
  return new Set(
    def.models.filter((model) => model.modelName === modelName).map((model) => model.kind),
  );
}

/**
 * 一个模型名在这条连接上是否可选：名字被定义声明过（按声明的 kind 归类），或名字未声明但来自
 * openai 兼容端点的远端发现（定义服务该 kind 且逐模型白名单放行，空 = 全部启用）。
 *
 * 这是「模型选择合法性」的唯一判定处：显式默认（{@link setPersonalModelDefault}）与项目级
 * 显式覆盖（`projectModelOverride.ts`）共用，两处口径不得漂移。
 */
export function modelSelectableOnConnection(
  def: ProviderDef,
  config: ProviderConfig,
  kind: ModelKind,
  modelName: string,
): boolean {
  const declaredKinds = declaredKindsFor(def, modelName);
  return (
    declaredKinds.has(kind) ||
    (declaredKinds.size === 0 &&
      def.transport === "openai_compatible" &&
      def.models.some((model) => model.kind === kind) &&
      (config.enabledModels.length === 0 || config.enabledModels.includes(modelName)))
  );
}

/** 保存默认选择时的失败原因；`code` 稳定，调用方据此选 HTTP 状态与提示文案。 */
export class OwnerModelSourceError extends Error {
  /** 不传 `message` 时用 code 当消息；code 稳定，调用方据此选错误响应。 */
  constructor(
    readonly code:
      | "unknown_provider"
      | "model_not_available"
      | "connection_not_enabled"
      | "invalid_kind",
    message?: string,
  ) {
    super(message ?? code);
  }
}

/**
 * 保存（或替换）用户某类模型的默认选择。
 *
 * 校验三件事：目标定义对这个用户可见；选定的层里该连接已启用；模型在这条连接上合法——
 * 名字被定义声明过（按声明的 kind 归类），或名字未声明但来自 openai 兼容端点的远端发现
 * （`discoverProviderModels` 的 remote 条目不进定义；此时要求定义服务该 kind 且逐模型
 * 白名单放行，空 = 全部启用，与目录与生成链的 in-service 口径一致）。
 * 通过后整行改写：只动这一个 kind，其余 kind 的原值保留。
 */
export function setPersonalModelDefault(
  db: MarkArtLandDb,
  userId: string,
  input: {
    kind: ModelKind;
    providerId: string;
    modelName: string;
    scope: PersonalModelScope;
  },
): void {
  const kind = KINDS.includes(input.kind as (typeof KINDS)[number])
    ? (input.kind as ModelKind)
    : null;
  if (!kind) throw new OwnerModelSourceError("invalid_kind");
  // 选定来源必须是这个用户可见的定义——内置的，或用户自己的个人定义（D-005）。别人的个人定义
  // 永远不可见，所以在这里落成 unknown_provider。
  const def = findVisibleProviderDefinition(db, userId, input.providerId);
  if (!def) throw new OwnerModelSourceError("unknown_provider");
  // 个人定义只存在于个人层。若接受 scope=system，会记下一个永远解析不到系统行、必定不可用的默认，
  // 所以直接拒绝。
  if (input.scope === "system" && isPersonalProviderId(input.providerId)) {
    throw new OwnerModelSourceError("unknown_provider");
  }

  const scopeOwner = input.scope === "user" ? userId : null;
  const row = configRowForScope(db, input.providerId, scopeOwner);
  if (!row || !row.enabled) throw new OwnerModelSourceError("connection_not_enabled");
  const config = ProviderConfigSchema.parse(row);
  // 名字被定义声明 → 按声明的 kind 归类（`enabledModels` 是没有 kind 列的裸名，不能靠它定归属）。
  // 名字未被声明 → 只可能来自 openai 兼容端点的远端发现（面板「拉取模型」列出的就是这些 remote
  // 条目），沿用 registry 的 in-service 口径放行。判定实现在 modelSelectableOnConnection，
  // 与项目级显式覆盖共用。
  if (!modelSelectableOnConnection(def, config, kind, input.modelName)) {
    throw new OwnerModelSourceError("model_not_available");
  }

  const defaults = readDefaults(db, userId);
  defaults[kind] = PersonalModelDefault.parse({
    providerId: input.providerId,
    modelName: input.modelName,
    scope: input.scope,
  });
  writeDefaults(db, userId, defaults);
}

/** 清掉某类模型的显式默认，之后这一类回到全局解析链；其余 kind 不动。 */
export function clearPersonalModelDefault(
  db: MarkArtLandDb,
  userId: string,
  kind: ModelKind,
): void {
  const defaults = readDefaults(db, userId);
  delete defaults[kind];
  writeDefaults(db, userId, defaults);
}

/** 显式默认的解析结果：模型引用、原始选择、凭证层与来源可用性。 */
export interface OwnerModelSource {
  /** `providerId::modelName` 形态的模型引用。 */
  ref: string;
  default: PersonalModelDefault;
  tier: ProviderConfigTier;
  /** 选定的连接已被停用或删除——调用方必须失败，不得回退到官方源。 */
  unavailable: boolean;
}

/**
 * 用户的显式默认及其来源的当前可用性。没有存过显式默认返回 null，调用方沿用既有的全局解析链。
 * `unavailable` 只表示连接当前不可用，不代表这条默认被清除。
 */
export function ownerDefaultModelSource(
  db: MarkArtLandDb | DbTransaction,
  ownerId: string | null,
  kind: ModelKind,
): OwnerModelSource | null {
  if (!ownerId) return null;
  const chosen = readDefaults(db, ownerId)[kind];
  if (!chosen) return null;
  const tier: ProviderConfigTier = chosen.scope === "user" ? "user" : "system";
  const row = configRowForScope(db, chosen.providerId, chosen.scope === "user" ? ownerId : null);
  const available = !!row && row.enabled;
  return {
    ref: encodeModelRef(chosen.providerId, chosen.modelName),
    default: chosen,
    tier,
    unavailable: !available,
  };
}

/**
 * 判断 `modelRef` 是否正好是 owner 该类模型的显式默认、且来源连接当前不可用。
 *
 * 调用时用它来决定「失败并给出稳定错误」还是「继续用官方连接」——只比对 providerId，
 * 所以换一个同 provider 的模型仍按显式默认处理。
 */
export function ownerDefaultUnavailable(
  db: MarkArtLandDb | DbTransaction,
  ownerId: string | null,
  kind: ModelKind,
  modelRef: string | null | undefined,
): boolean {
  const source = ownerDefaultModelSource(db, ownerId, kind);
  if (!source || !source.unavailable || !modelRef) return false;
  const requested = parseModelRef(modelRef);
  return requested.providerId === source.default.providerId;
}

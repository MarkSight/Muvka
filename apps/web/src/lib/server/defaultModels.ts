/**
 * 每种模型只有一个权威默认值的解析入口：先看用户显式默认，再走全局默认绑定，最后回退第一个启用
 * 的 provider。
 *
 * 数据通道：`model_bindings` 的全局默认行 + 用户的个人默认（`personalModels`）+ 按 owner 折叠层级
 * 的 provider 配置 → 本模块 → 生成路由 / worker / 状态灯等调用方。
 * 不变量：模型选择只有全局一层，不得再引入项目级、会话级或其他隐藏层——历史上多出的一层项目默认
 *   会静默压过全局绑定，导致「全局切了不生效」和对话中途换 provider。每次分层返工都在这里加回一层，
 *   所以 resolver 入口的注释是硬约束；见 docs/fixlog/20260622-模型解析折叠为单一全局默认.md。
 * 边界：`projectId` 只用于推导 owner，从而决定用个人连接还是系统连接；它不参与模型选择。
 */
import { type DbTransaction, type MarkArtLandDb, modelBindings } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  type ModelKind,
  type ProviderConfig,
  type ProviderDef,
  modelKindForTask,
} from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import { defaultTextModelName, encodeModelRef } from "./llm";
import { ownerDefaultModelSource } from "./personalModels";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "./providerConfigResolution";
import { visibleProviderDefinitions } from "./providerDefinitions";

interface DefaultBinding {
  kind: string;
  providerId: string;
  modelName: string;
}

interface ResolveDefaultModelRefInput {
  kind: ModelKind;
  bindings: DefaultBinding[];
  configs: ProviderConfig[];
  defs: ProviderDef[];
}

/**
 * 解析某一种模型的全局默认 ref：命中全局默认绑定就用它，否则取第一个启用了该 kind 的 provider。
 *
 * 返回 null 表示没有任何可用来源，调用方应报「未配置模型」而不是继续。
 */
export function resolveDefaultModelRef(input: ResolveDefaultModelRefInput): string | null {
  // 唯一真源：该 kind 的全局默认绑定，回退第一个启用的 provider。这里刻意没有项目级模型层——
  // 项目默认曾经静默压过全局绑定（改全局模型不生效，对话甚至会中途换 provider），已折叠掉；
  // 不得再引入任何隐藏层。会话级覆盖只在 agent 对话选择器里、逐轮显式传入，不落在这一层。
  // 见 docs/fixlog/20260622-模型解析折叠为单一全局默认.md
  const binding = input.bindings.find((row) => row.kind === input.kind);
  if (binding) return encodeModelRef(binding.providerId, binding.modelName);

  const enabled = new Set(
    input.configs.filter((config) => config.enabled).map((config) => config.providerId),
  );
  for (const def of input.defs) {
    if (!enabled.has(def.id)) continue;
    const model = def.models.find((candidate) => candidate.kind === input.kind);
    if (model) return encodeModelRef(def.id, model.modelName);
  }
  return null;
}

/**
 * 在「已启用，且定义声明了该 kind」的 provider 里取第一个模型。
 *
 * `defs` 顺序即优先级（内置定义在前）；`configs` 需已按 owner 折叠层级。找不到返回 null。
 */
function firstEnabledModelForKind(
  kind: ModelKind,
  configs: ProviderConfig[],
  defs: ProviderDef[],
): { providerId: string; modelName: string } | null {
  const enabled = new Set(
    configs.filter((config) => config.enabled).map((config) => config.providerId),
  );
  for (const def of defs) {
    if (!enabled.has(def.id)) continue;
    const model = def.models.find((candidate) => candidate.kind === kind);
    if (model) return { providerId: def.id, modelName: model.modelName };
  }
  return null;
}

/**
 * 修掉已失效的全局默认绑定：provider 被停用/删除，或该 provider 不再声明这一 kind 的模型时，
 * 换成第一个可用来源；没有可用来源就保持原样，等真正解析时再报错。
 *
 * 只看系统层（`ownerId=null`）——全局绑定是所有人的兜底，有效性不能依赖某个用户的个人连接，
 * 也不允许指向个人定义（那是一个用户私有、别人看不见的行）。
 */
export function repairInvalidDefaultModelBindings(db: MarkArtLandDb | DbTransaction): void {
  // 全局默认绑定只对系统层校验：它是所有人的兜底，有效性不能依赖任何单个用户的个人连接
  // （ownerId=null 强制按系统层取）。同理，目标只能是被内置定义声明的模型——全局绑定
  // 不得指向某个用户私有的定义。
  const configs = enabledProviderConfigsForOwner(db, null).map((entry) => ({
    ...entry.config,
    lastTestAt: null,
    lastTestOk: null,
  }));
  const enabled = new Set(configs.map((config) => config.providerId));
  const bindings = db
    .select()
    .from(modelBindings)
    .where(and(eq(modelBindings.slot, "default"), isNull(modelBindings.projectId)))
    .all();

  for (const binding of bindings) {
    if (!["text", "image", "video", "tts"].includes(binding.kind)) continue;
    const kind = binding.kind as ModelKind;
    const provider = BUILTIN_PROVIDERS.find((def) => def.id === binding.providerId);
    const valid =
      enabled.has(binding.providerId) && !!provider?.models.some((model) => model.kind === kind);
    if (valid) continue;

    const replacement = firstEnabledModelForKind(kind, configs, BUILTIN_PROVIDERS);
    if (!replacement) continue;
    db.update(modelBindings)
      .set({ providerId: replacement.providerId, modelName: replacement.modelName })
      .where(eq(modelBindings.id, binding.id))
      .run();
  }
}

/**
 * 项目上下文里某种模型的默认 ref。`projectId` 只用来推导 owner（决定用谁的 provider 配置层），
 * 模型绑定本身仍是全局的——没有项目层也没有用户层，见
 * docs/designs/2026-08-20-用户绑定LLM连接隔离.md 的「范围收缩」。
 */
export function defaultModelRefForKind(
  db: MarkArtLandDb,
  // 模型绑定本身仍只有全局一层（没有项目/用户层），projectId 只用来推导下面用哪一层 provider 配置。
  projectId: string,
  kind: ModelKind,
): string | null {
  return defaultModelRefForOwner(db, resolveOwnerIdForProject(db, projectId), kind, projectId);
}

/**
 * {@link defaultModelRefForKind} 的 owner 版，给拿不到项目、只知道自己属于谁的调用方用
 * （例如首页顶栏的连接灯、以「无项目」方式跑的生成）。绑定本身依然是全局的，
 * 只有 provider 配置层需要 owner 才能决定。
 */
export function defaultModelRefForOwner(
  db: MarkArtLandDb,
  ownerId: string | null,
  kind: ModelKind,
  // 只透传给 `defaultTextModelName` 的项目级补充回退（审计/skill 接线用）；没有项目的调用方不传。
  projectIdForTextFallback?: string,
): string | null {
  // 用户显式选定的默认模型（个人或官方源）对所有 kind 都优先于全局链；owner 归 personalModels 管。
  const explicit = ownerDefaultModelSource(db, ownerId, kind);
  if (explicit) return explicit.ref;

  if (kind === "text" && projectIdForTextFallback !== undefined) {
    const textModel = defaultTextModelName(db, projectIdForTextFallback);
    if (textModel) return textModel;
  }
  const bindings = db
    .select({
      kind: modelBindings.kind,
      providerId: modelBindings.providerId,
      modelName: modelBindings.modelName,
    })
    .from(modelBindings)
    .where(and(eq(modelBindings.slot, "default"), isNull(modelBindings.projectId)))
    .all();
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) => ({
    ...entry.config,
    lastTestAt: null,
    lastTestOk: null,
  }));

  // 定义按用户解析（D-005）：owner 自己登记的连接是「第一个启用 provider」的一等候选，
  // 而上面的全局绑定仍必须指向内置 provider（它是共享行，不能指向某个用户的定义）。
  return resolveDefaultModelRef({
    kind,
    bindings,
    configs,
    defs: visibleProviderDefinitions(db, ownerId),
  });
}

/**
 * 任务上下文的默认模型：显式传了就用显式的，否则按任务类型推出模型 kind 再解析；
 * 推不出 kind 的任务返回 null（表示这类任务不需要模型）。
 */
export function defaultModelRefForTaskType(
  db: MarkArtLandDb,
  projectId: string,
  type: string,
  explicitModel?: string | null,
  relatedObjectKind?: string | null,
): string | null {
  if (explicitModel) return explicitModel;
  const kind = modelKindForTask({ type, relatedObjectKind });
  return kind ? defaultModelRefForKind(db, projectId, kind) : null;
}

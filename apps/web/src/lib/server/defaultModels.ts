/**
 * 每种模型只有一个权威默认值的解析入口：先看项目显式覆盖（智能体面板选择，见 `projectModelOverride`），
 * 再看用户显式默认，然后全局默认绑定，最后回退第一个启用的 provider。
 *
 * 数据通道：`model_bindings` 的项目覆盖行与全局默认行 + 用户的个人默认（`personalModels`）+
 * 按 owner 折叠层级的 provider 配置 → 本模块 → 生成路由 / worker / 状态灯等调用方。
 * 不变量：禁止隐藏层——每一层都必须是用户可见、可主动改写、可清除的显式选择（项目覆盖在项目面板
 *   回显，个人默认在设置页回显）。20260622 折叠掉的是设置页暗中遗留、静默压过全局绑定导致
 *   「全局切了不生效、对话中途换 provider」的隐藏项目层；2026-10-07 起面板选择升级为显式项目
 *   覆盖（用户决策：任务跟随面板选择），见 docs/fixlog/2026-10-07-项目级模型覆盖.md。
 * 边界：`projectId` 参与两件事——项目覆盖行的定位与 owner 推导（决定用个人连接还是系统连接）；
 *   没有项目的调用方（直呼 {@link defaultModelRefForOwner}）自然跳过项目层。
 */
import { type DbTransaction, type MuvkaDb, modelBindings } from "@muvka/db";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import {
  type ModelDef,
  type ModelKind,
  type ProviderConfig,
  type ProviderDef,
  modelKindForTask,
} from "@muvka/shared";
import { and, eq, isNull } from "drizzle-orm";
import { defaultTextModelName, encodeModelRef } from "./llm";
import { ownerDefaultModelSource } from "./personalModels";
import { projectModelOverrideRef } from "./projectModelOverride";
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
 * 边界：这一层是「无项目覆盖时的全局链」，项目显式覆盖在 {@link defaultModelRefForKind} 里、
 * 调到本函数之前就已短路返回。
 */
export function resolveDefaultModelRef(input: ResolveDefaultModelRefInput): string | null {
  // 该 kind 的全局默认绑定，回退第一个启用的 provider。20260622 折叠掉的是隐藏项目层
  // （设置页暗中遗留、静默压过全局绑定）；现在的项目覆盖是显式的（面板选择、可清除），
  // 在 defaultModelRefForKind 里优先消费，不在这里。见 docs/fixlog/2026-10-07-项目级模型覆盖.md。
  const binding = input.bindings.find((row) => row.kind === input.kind);
  if (binding) return encodeModelRef(binding.providerId, binding.modelName);

  const fallback = firstEnabledModelForKind(input.kind, input.configs, input.defs);
  return fallback ? encodeModelRef(fallback.providerId, fallback.modelName) : null;
}

/** 选装语音模型可以显式绑定，不随共享连接抢占自动回退。 */
export function allowsImplicitModelDefault(model: ModelDef | undefined): boolean {
  return model !== undefined && (model.kind !== "tts" || !model.requiresExplicitSelection);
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
    const model = def.models.find(
      (candidate) => candidate.kind === kind && allowsImplicitModelDefault(candidate),
    );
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
export function repairInvalidDefaultModelBindings(db: MuvkaDb | DbTransaction): void {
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
    if (!["text", "image", "video", "tts", "transcription"].includes(binding.kind)) continue;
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
 * 项目上下文里某种模型的默认 ref：项目显式覆盖（面板选择）最优先，之后才走 owner 的全局链
 * （用户显式默认 → 全局绑定 → 首个启用 provider）。
 *
 * 覆盖行指向的连接失效时不在这里拦截——与显式默认同一口径，任务执行时以
 * `connection_unavailable` 硬失败；入队路由（如章节事件提取）另有提交前预检。
 */
export function defaultModelRefForKind(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  kind: ModelKind,
): string | null {
  const override = projectModelOverrideRef(db, projectId, kind);
  if (override) return override;
  return defaultModelRefForOwner(db, resolveOwnerIdForProject(db, projectId), kind, projectId);
}

/**
 * {@link defaultModelRefForKind} 的 owner 版，给拿不到项目、只知道自己属于谁的调用方用
 * （例如首页顶栏的连接灯、以「无项目」方式跑的生成）。绑定本身依然是全局的，
 * 只有 provider 配置层需要 owner 才能决定。
 */
export function defaultModelRefForOwner(
  db: MuvkaDb | DbTransaction,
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
  db: MuvkaDb,
  projectId: string,
  type: string,
  explicitModel?: string | null,
  relatedObjectKind?: string | null,
): string | null {
  if (explicitModel) return explicitModel;
  const kind = modelKindForTask({ type, relatedObjectKind });
  return kind ? defaultModelRefForKind(db, projectId, kind) : null;
}

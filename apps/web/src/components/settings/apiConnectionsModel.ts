"use client";

/**
 * 「模型服务」分类视图的派生逻辑 owner：把 `/api/me/providers` 的响应算成卡片要用的视图数据。
 *
 * 数据通道：`/api/me/providers` GET → {@link useConnectionsQuery} → 本模块 → `ClassifiedConnections`
 * 与卡片组件。本模块只读不写，写操作由组件用 mutation 发。
 * 边界：不渲染 DOM、不发请求，所以分类规则可以脱离浏览器测。分类只按声明的模型与协议矩阵推导，
 * 不按品牌名猜、也不看连接测试结果。
 * 不变量：
 *   1. 卡片只属于连接自己声明过的类别；声明了类别但还没有模型的连接显示为待添加，不是隐藏；
 *   2. 搜索与状态过滤只在当前类别里收窄，清空条件只会恢复当前类别，不会漏出别的类别行；
 *   3. `enabledModels` 为空数组表示该连接的全部模型都启用（`ProviderRegistry.enabledModels`
 *      的旧语义），非空时才是白名单；
 *   4. 模型与凭证的解析各只有一条链，没有项目级层：模型是全局默认绑定 → 首个启用 provider，
 *      凭证是个人连接 → 系统连接。不得再引入隐藏层，见
 *      docs/fixlog/20260622-模型解析折叠为单一全局默认.md。
 *   5. 行头的链接状态标签读 `provider_configs.lastTestOk` 的投影（{@link ConnectionCard.testOk}），
 *      写它的是模型行触发的整体连接测试，见 docs/designs/2026-10-07-模型行整体连接测试.md。
 */

import { api } from "@/lib/api";
import { dictLookup } from "@/lib/i18n/lookup";
import { useI18n } from "@/lib/i18n/provider";
import {
  CONNECTION_KINDS,
  CONNECTION_MAX_MODELS,
  type ConnectionKind,
  CreatePersonalProviderBodySchema,
  type PersonalProviderDefinitionInput,
  TransportKind,
  transportAllowsKind,
} from "@markartland/shared";
import { resolveEffectiveConcurrency } from "@markartland/shared";
import { useQuery } from "@tanstack/react-query";

/** GET 返回的一条连接定义，只列了分类视图会用的字段。 */
export interface ConnectionDefinitionDto {
  id: string;
  name: string;
  description: string;
  /** 协议 id（`TransportKind` 的字面量）。 */
  transport: string;
  /** `builtin` 是官方预设，`personal` 是用户自己建的。 */
  origin: "builtin" | "personal";
  /** 用户注册这条连接时勾选的类别。 */
  capabilities: ConnectionKind[];
  /** 至少有一个模型落在合法协议上的类别，可能少于 `capabilities`。 */
  offeredKindList: ConnectionKind[];
  /** 每个类别已声明的模型 id。 */
  modelsByKind?: Partial<Record<ConnectionKind, string[]>>;
  /** 个人定义的乐观锁序号；内置定义为 null。 */
  revision: number | null;
  /** 创建请求的幂等键（D-006）。 */
  requestId: string | null;
}

/**
 * GET 返回的完整定义行，这里只把视图要渲染的字段打了类型。`inputs` 驱动管理面板的
 * URL / 密钥表单。
 */
export interface ConnectionProviderDto {
  id: string;
  name: string;
  description: string;
  /** 定义声明的默认并发；覆盖值为空时调度器用它。 */
  defaultConcurrency?: number;
  inputs?: {
    key: string;
    type?: string;
    label?: string;
    placeholder?: string;
    required?: boolean;
    /** 由定义固定取值（官方端点），只读展示，从不进入编辑表单。 */
    fixed?: boolean;
  }[];
  /**
   * GET 返回的是完整定义行，所以协议和声明的端点随 provider 一起下发——添加模板
   * 预填表单时不用再发一次请求。
   */
  transport?: string;
  endpoints?: {
    baseUrl?: string;
    submitPath?: string;
    pollPath?: string;
    authHeader?: string;
    authPrefix?: string;
  };
  models?: {
    kind: string;
    modelName: string;
    name?: string;
    /** 模型级协议覆盖；不写表示沿用 provider 的。 */
    transport?: string;
    /** 只有视频模型用到的提示词方言。 */
    promptFormat?: string;
    /** 文本模型是否支持图像输入；未声明 = 无证据（界面标「未核实」）。 */
    supportsVision?: boolean;
    /** 只有文本模型有：上下文 token 上限。 */
    contextWindow?: number;
    /** 只有文本模型有：单次输出 token 上限。 */
    maxOutputTokens?: number;
  }[];
}

/**
 * 连接声明的一个模型，规格化到可以往返编辑的形态。这是个人连接的权威模型表：以 owner
 * 注册的为准，不是远端接口当时恰好通告了什么。
 */
export interface DeclaredConnectionModel {
  kind: ConnectionKind;
  modelName: string;
  name: string;
  transport?: string;
  promptFormat?: string;
  /**
   * 只有文本模型有：上下文 token 上限与单次输出上限。设置页输入模型名时自动拉取并回填，用户可改。
   * 省略表示「未声明」，落库后由 `TextModelDefSchema` 的默认值兜底。
   *
   * 编辑往返必须原样带回这两个值：`personalDefinitionUpdate` 发的是完整定义，漏掉它们等于把用户
   * 确认过的长度在改一次显示名之后静默重置。
   */
  contextWindow?: number;
  maxOutputTokens?: number;
}

/** 定义声明的端点覆盖；每次编辑都原样带回。 */
export interface ConnectionEndpointOverrides {
  submitPath: string;
  pollPath: string;
  authHeader: string;
  authPrefix: string;
}

/** baseUrl / apiKey 之外声明的输入项（D-003 高级选项）。 */
export interface ConnectionExtraInput {
  key: string;
  label: string;
  type: string;
  required: boolean;
  placeholder: string;
}

/**
 * 一行 provider 配置。`/api/me/providers` 只返回当前用户这一层的行（`providerConfigs.userId`
 * 非空，每 provider 至多一条），系统层的行不在这个接口的返回里；同一个 providerId 的用户行按
 * 「个人连接压过系统连接」的规则生效，折叠由 `providerConfigResolution` 负责，不在前端。
 */
export interface ConnectionConfigDto {
  providerId: string;
  enabled: boolean;
  /** 已经存了值的输入 key；值本身不回传。 */
  setKeys: string[];
  /** URL 原样回显，密码型字段回显服务端的掩码；提交掩码等于「保留原密钥」。 */
  inputValues: Record<string, string>;
  /** null = 从未测试过。 */
  lastTestOk: boolean | null;
  /** 上次测试时间，单位 ms epoch；null = 从未测试。 */
  lastTestAt?: number | null;
  /** 空数组 = 该连接的全部模型都启用；非空时是白名单。 */
  enabledModels: string[];
  /** 个人并发覆盖；null / 缺省 = 沿用 provider 默认。 */
  concurrency?: number | null;
}

/** `/api/me/providers` GET 的响应体。 */
export interface ConnectionsResponse {
  /** 完整定义行，含协议与端点。 */
  providers: ConnectionProviderDto[];
  /** 分类视图要的元数据；缺少定义时该 provider 无法成卡。 */
  definitions?: ConnectionDefinitionDto[];
  /** 已保存的配置行。 */
  configs: ConnectionConfigDto[];
}

/**
 * 删除路由在 409 `provider_in_use` 里给的一条阻塞引用，字段与服务端 `ProviderReference`
 * 摘要对齐（D-006），列表因此能说出「还有谁在指向它」，而不是一句笼统的「使用中」。
 */
export interface ConnectionReferenceDto {
  kind: "default_model" | "project_binding" | "active_task" | "external_file";
  label: string;
  href: string | null;
  id: string;
  /** 引用方属于个人层还是系统层。 */
  scope: "user" | "system";
}

/** 连接仍被引用时删除路由返回的 409 响应体。 */
export interface DeleteBlockedBody {
  error: "provider_in_use";
  references: ConnectionReferenceDto[];
}

/** 「我的连接」列表里的一行，已分类并带好视图字段。 */
export interface ConnectionCard {
  id: string;
  name: string;
  description: string;
  origin: "builtin" | "personal";
  /** 用户这一层是否已有配置行（系统层不算）；true 才排进「我的连接」段。 */
  configured: boolean;
  /** 配置行是否启用；没有配置行时为 false。 */
  enabled: boolean;
  /**
   * 模型行的整体连接测试结论（`provider_configs.lastTestOk` 的投影）。`null` = 从未测过，
   * 行头第三个标签按这三档取值。
   */
  testOk: boolean | null;
  /**
   * 已启用模型的裸名白名单。空数组表示全部已声明的模型都启用——生成侧
   * `ProviderRegistry.enabledModels` 就是这个旧语义，所以每模型开关必须按同一条规则推导状态。
   */
  enabledModels: string[];
  /** 这条连接声明过的类别（驱动「待添加模型」）。 */
  capabilities: ConnectionKind[];
  /** provider 级协议（取自定义）。 */
  transport: string;
  /** 当模板预填添加表单时用的官方端点：定义声明的 baseUrl，没有就空串。 */
  defaultBaseUrl: string;
  /** 当前类别下已声明的模型 id。 */
  modelsInCurrentKind: string[];
  /**
   * 定义声明的全部模型，跨所有类别。个人连接编辑要从这里重建，而不是
   * `modelsInCurrentKind`：只回传当前类别会悄悄删掉该连接其他类别的模型。
   */
  declaredModels: DeclaredConnectionModel[];
  /** 定义声明的端点覆盖；每次编辑都原样保留。 */
  endpoints: ConnectionEndpointOverrides;
  /** baseUrl / apiKey 之外声明的输入项；每次编辑都原样保留。 */
  extraInputs: ConnectionExtraInput[];
  /**
   * 个人定义的乐观锁计数（内置定义为 null）。每次编辑定义都要带上它，并发编辑才会收到
   * 409 而不是被静默覆盖。
   */
  revision: number | null;
  /** 连接声明了这个类别，但还没有该类别的模型。 */
  isDraftForCurrentKind: boolean;
  /** 不含凭证的地址，完整值只留在编辑表单里（D-001）。 */
  hostLabel: string;
  /**
   * 定义声明过的 URL / 密钥输入项——管理面板只渲染这些字段，所以不存在的 key 提交不出去
   * （API 会拒）。`fixed` 的项（内置厂商官方 baseUrl）既不渲染也不随提交发出。
   */
  inputs: { key: string; type: string; label?: string; required: boolean; fixed: boolean }[];
  /** 已保存值的掩码形态：URL 原样，密码字段是掩码。 */
  inputValues: Record<string, string>;
  /** 个人并发覆盖（null = 未设置）。 */
  concurrencyOverride: number | null;
  /** 调度器实际使用的并发（覆盖 → 定义默认 → 1）。 */
  effectiveConcurrency: number;
  /** 生效值的来源：个人设置或 provider 默认。 */
  concurrencySource: "personal" | "default";
  /** provider 默认并发，供输入框 placeholder。 */
  defaultConcurrency: number;
  /**
   * 文本模型的视觉能力：modelName → `supportsVision`，没声明的值为 undefined。单独成表而不进
   * `declaredModels`，因为后者会原样回写到个人定义更新（strict schema 不收该字段）。
   */
  visionByModel: Record<string, boolean | undefined>;
}

/**
 * 这条定义服务的类别。优先用用户勾选的 `capabilities`，为空才退回 `offeredKindList`；
 * 返回顺序固定按 `CONNECTION_KINDS` 的展示顺序，与页签顺序一致。
 */
export function categoriesForDefinition(def: ConnectionDefinitionDto): ConnectionKind[] {
  const declared = def.capabilities.length > 0 ? def.capabilities : def.offeredKindList;
  return CONNECTION_KINDS.filter((kind) => declared.includes(kind));
}

/**
 * 已保存 baseUrl 的 `host:port`——卡片上不出现凭证和路径（D-001：地址只显示无凭证的主机名）。
 * 空值或解析失败返回空串，调用方按「没有地址」渲染。
 */
export function connectionHostLabel(baseUrl: string | undefined): string {
  if (!baseUrl) return "";
  try {
    const url = new URL(baseUrl);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return "";
  }
}

/**
 * 添加模板预填的端点：只认定义声明的 baseUrl。输入项里的占位符刻意忽略——占位符
 * （如 `https://api.example.com/v1`）是形如 URL 的假值，任何模板都不得拿它当厂商端点。
 * 返回空串表示没有官方端点，表单留空由用户自己填。
 */
export function providerDefaultBaseUrl(provider: ConnectionProviderDto): string {
  return provider.endpoints?.baseUrl?.trim() ?? "";
}

/**
 * 管理面板提交的输入值：baseUrl 留空且定义带内置端点时，提交内置默认值——表单以它作 placeholder，
 * 用户没改就等于接受它（F-002）。已有非空值原样保留。
 */
export function resolveSubmittedInputs(
  values: Record<string, string>,
  defaultBaseUrl: string,
): Record<string, string> {
  if (!defaultBaseUrl || !("baseUrl" in values) || values.baseUrl?.trim()) return values;
  return { ...values, baseUrl: defaultBaseUrl };
}

/**
 * 按输入声明的 `required` 找出尚未填写的键，添加抽屉与服务端 `assertRequiredInputs` 同一口径；
 * 不再用协议名单硬编码「哪些连接可以不填 key」（F-003）。
 */
export function missingRequiredInputKeys(
  inputs: readonly { key: string; required?: boolean }[],
  values: Record<string, string>,
): string[] {
  return inputs
    .filter((input) => (input.required ?? true) && !values[input.key]?.trim())
    .map((input) => input.key);
}

/**
 * 必填的密钥型输入里是否还有没存值的：启用开关会在没有凭证时就建出配置行，行存在不等于已配置，
 * 缺必填 key 的连接不得显示「已配置」。只看 password 型输入——URL 类输入有内置默认端点兜底，
 * 留空合法；`fixed` 输入由定义固定取值，不需要用户填。
 */
function missingRequiredSecret(
  inputs: ConnectionProviderDto["inputs"],
  setKeys: readonly string[] | undefined,
): boolean {
  const saved = new Set(setKeys);
  return (inputs ?? []).some(
    (input) =>
      input.type === "password" &&
      (input.required ?? true) &&
      !input.fixed &&
      !saved.has(input.key),
  );
}

/**
 * 把 GET 响应组装成当前类别的卡片列表。
 *
 * 只有同时有定义行与类别归属的连接才成卡：定义缺失时跳过（配置行还在但定义已不可见的
 * 情况不显示）。排序是「已配置 → 已启用 → 名称」，让列表先读「我的、能用的」再读「可添加的」。
 */
export function buildConnectionCards(
  data: ConnectionsResponse,
  kind: ConnectionKind,
): ConnectionCard[] {
  const definitionById = new Map((data.definitions ?? []).map((def) => [def.id, def]));
  const configByProvider = new Map(data.configs.map((config) => [config.providerId, config]));
  const cards: ConnectionCard[] = [];

  for (const provider of data.providers) {
    const def = definitionById.get(provider.id);
    if (!def) continue;
    const categories = categoriesForDefinition(def);
    // 连接归属某个类别看它有没有「声明」这个类别：声明了但还没有模型的连接照样显示，
    // 只是标记为待添加模型（D-002）。
    if (!categories.includes(kind)) continue;

    const config = configByProvider.get(provider.id);
    // 只有模型落在合法协议上才算「这个类别有模型」，否则视为待添加。
    const declaredForKind = def.offeredKindList.includes(kind);
    const modelsInCurrentKind = declaredForKind ? (def.modelsByKind?.[kind] ?? []) : [];
    const concurrency = resolveEffectiveConcurrency(
      config?.concurrency,
      provider.defaultConcurrency,
    );
    cards.push({
      id: def.id,
      name: def.name,
      description: def.description,
      origin: def.origin,
      configured: Boolean(config) && !missingRequiredSecret(provider.inputs, config?.setKeys),
      enabled: config?.enabled ?? false,
      testOk: config?.lastTestOk ?? null,
      enabledModels: config?.enabledModels ?? [],
      capabilities: categories,
      transport: def.transport,
      defaultBaseUrl: providerDefaultBaseUrl(provider),
      modelsInCurrentKind,
      declaredModels: declaredModelsOf(provider),
      endpoints: endpointOverridesOf(provider),
      extraInputs: extraInputsOf(provider),
      revision: def.revision,
      isDraftForCurrentKind: modelsInCurrentKind.length === 0,
      hostLabel: connectionHostLabel(config?.inputValues.baseUrl),
      inputs: (provider.inputs ?? []).map((input) => ({
        key: input.key,
        type: input.type ?? "text",
        label: input.label,
        required: input.required ?? true,
        fixed: input.fixed ?? false,
      })),
      inputValues: config?.inputValues ?? {},
      concurrencyOverride: config?.concurrency ?? null,
      effectiveConcurrency: concurrency.value,
      concurrencySource: concurrency.source,
      defaultConcurrency: resolveEffectiveConcurrency(null, provider.defaultConcurrency).value,
      visionByModel: visionByModelOf(provider),
    });
  }

  // 已配置的排前面，其次已启用，最后按名称：列表先读「我的、能用的」，再读「可添加的」。
  return cards.sort((left, right) => {
    if (left.configured !== right.configured) return left.configured ? -1 : 1;
    if (left.enabled !== right.enabled) return left.enabled ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
}

/** 状态筛选项：`all` 不过滤，另两个只留已配置 / 已启用的连接。 */
export type ConnectionStatusFilter = "all" | "configured" | "enabled";

/**
 * 当前类别的搜索加状态过滤。调用方传进来的 `cards` 已经是当前类别的，这里只做收窄；
 * 搜索词不会放宽类别，所以别的类别的命中不会出现在结果里（D-001 / D-009）。
 * 匹配名称、描述、id 和当前类别的模型 id，大小写不敏感。
 */
export function filterConnectionCards(
  cards: readonly ConnectionCard[],
  input: { kind: ConnectionKind; search: string; status: ConnectionStatusFilter },
): ConnectionCard[] {
  const term = input.search.trim().toLowerCase();
  return cards.filter((card) => {
    if (input.status === "configured" && !card.configured) return false;
    if (input.status === "enabled" && !card.enabled) return false;
    if (!term) return true;
    if (card.name.toLowerCase().includes(term)) return true;
    if (card.description.toLowerCase().includes(term)) return true;
    if (card.id.toLowerCase().includes(term)) return true;
    return card.modelsInCurrentKind.some((model) => model.toLowerCase().includes(term));
  });
}

/**
 * 页签上的每类计数：数的是已配置的「连接」条数，不是模型数。同一条连接声明了多个类别时，
 * 每个类别各计一次。
 */
export function connectionCountsByKind(data: ConnectionsResponse): Record<ConnectionKind, number> {
  const counts = Object.fromEntries(CONNECTION_KINDS.map((kind) => [kind, 0])) as Record<
    ConnectionKind,
    number
  >;
  const configured = new Set(data.configs.map((config) => config.providerId));
  for (const def of data.definitions ?? []) {
    if (!configured.has(def.id)) continue;
    for (const kind of categoriesForDefinition(def)) counts[kind] += 1;
  }
  return counts;
}

/* ── 单条定义声明的模型 ───────────────────────────────────────────────── */

/**
 * 模型长度字段的规范化：只带上真的声明过的项。
 *
 * 读定义、新增、编辑往返三处共用它，避免某一处漏一项——`personalDefinitionUpdate` 发的是完整定义，
 * 任何一处漏掉长度都会在下次保存时把它重置回默认值。
 */
function modelTokenFields(model: {
  contextWindow?: number;
  maxOutputTokens?: number;
}): { contextWindow?: number; maxOutputTokens?: number } {
  return {
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
  };
}

/**
 * 定义声明的模型，规格化成可以往返编辑的形态。类别不在 `CONNECTION_KINDS` 里的模型直接丢弃，
 * 非法类别不会进入编辑往返；`name` 缺省时用 `modelName`。
 */
export function declaredModelsOf(provider: ConnectionProviderDto): DeclaredConnectionModel[] {
  const out: DeclaredConnectionModel[] = [];
  for (const model of provider.models ?? []) {
    if (!(CONNECTION_KINDS as readonly string[]).includes(model.kind)) continue;
    out.push({
      kind: model.kind as ConnectionKind,
      modelName: model.modelName,
      name: model.name ?? model.modelName,
      ...(model.transport ? { transport: model.transport } : {}),
      ...(model.promptFormat ? { promptFormat: model.promptFormat } : {}),
      ...modelTokenFields(model),
    });
  }
  return out;
}

/** 文本模型的视觉能力表（只收 text 类别）；来源是定义里的 `supportsVision`。 */
export function visionByModelOf(
  provider: ConnectionProviderDto,
): Record<string, boolean | undefined> {
  const out: Record<string, boolean | undefined> = {};
  for (const model of provider.models ?? []) {
    if (model.kind === "text") out[model.modelName] = model.supportsVision;
  }
  return out;
}

/**
 * 定义的端点覆盖，缺省值与 `PersonalProviderDefinitionInputSchema.endpoints` 完全一致，
 * 这样不碰端点的编辑会原样写回，而不是把它们重置成空。
 */
export function endpointOverridesOf(provider: ConnectionProviderDto): ConnectionEndpointOverrides {
  return {
    submitPath: provider.endpoints?.submitPath ?? "",
    pollPath: provider.endpoints?.pollPath ?? "",
    authHeader: provider.endpoints?.authHeader ?? "Authorization",
    authPrefix: provider.endpoints?.authPrefix ?? "Bearer ",
  };
}

/**
 * baseUrl / apiKey 之外声明的输入项。定义 DTO 给的是完整 `ProviderDef` 输入表，前两项永远是
 * baseUrl 与 apiKey——这两项每次都由 `personalProviderInputs` 重建，回显它们只会多出一个
 * 重复 key，所以在这里被过滤掉。
 */
export function extraInputsOf(provider: ConnectionProviderDto): ConnectionExtraInput[] {
  return (provider.inputs ?? [])
    .filter((input) => input.key !== "baseUrl" && input.key !== "apiKey")
    .map((input) => ({
      key: input.key,
      label: input.label ?? input.key,
      type: input.type ?? "text",
      required: input.required ?? true,
      placeholder: input.placeholder ?? "",
    }));
}

/* ── 个人连接的模型编辑（管理面板） ───────────────────────────────────── */

/** `modelName` 是否已经在这条连接的 `kind` 类别下声明过。比较前去掉首尾空白。 */
export function isModelDeclared(
  models: readonly DeclaredConnectionModel[],
  kind: ConnectionKind,
  modelName: string,
): boolean {
  const target = modelName.trim();
  return models.some((model) => model.kind === kind && model.modelName === target);
}

/**
 * 追加一个模型后的声明列表。空白 id，或本类别下已经声明过的 id，都原样返回；调用方先查
 * {@link isModelDeclared} 才能解释原因，而不是让按钮看起来没反应。同一个 id 挂在别的类别下
 * 仍然合法（D-002：模型总是和 provider id 一起路由）。
 */
export function withModelAdded(
  models: readonly DeclaredConnectionModel[],
  input: {
    kind: ConnectionKind;
    modelName: string;
    name: string;
    transport?: string;
    contextWindow?: number;
    maxOutputTokens?: number;
  },
): DeclaredConnectionModel[] {
  const modelName = input.modelName.trim();
  if (!modelName || isModelDeclared(models, input.kind, modelName)) return [...models];
  return [
    ...models,
    {
      kind: input.kind,
      modelName,
      name: input.name.trim() || modelName,
      ...(input.transport ? { transport: input.transport } : {}),
      ...modelTokenFields(input),
    },
  ];
}

/** 从声明列表里去掉 `kind` 类别下的 `modelName`；其他类别不动。 */
export function withModelRemoved(
  models: readonly DeclaredConnectionModel[],
  kind: ConnectionKind,
  modelName: string,
): DeclaredConnectionModel[] {
  return models.filter((model) => !(model.kind === kind && model.modelName === modelName));
}

/* ── 模型长度展示 ─────────────────────────────────────────────────────── */

/**
 * 把 token 数缩成一眼能读的值：先试二进制进位（1024 的整数倍 → K/M），再试十进制进位
 * （1000 的整数倍 → K/M），都不是就原样返回。
 *
 * 两种进位都要，因为厂商两种都用：256×1024 = 262144 要显示成 `256K`，而 200000 要显示成 `200K`。
 * 不做四舍五入成近似值——设置页里的数字会被用户当成模型真实能力，「约 262K」这种写法只会让人
 * 分不清是 262144 还是 262000。
 */
export function formatTokenCount(tokens: number): string {
  for (const [base, suffix] of [
    [1_048_576, "M"],
    [1_000_000, "M"],
    [1_024, "K"],
    [1_000, "K"],
  ] as const) {
    if (tokens >= base && tokens % base === 0) return `${tokens / base}${suffix}`;
  }
  return String(tokens);
}

/**
 * 模型行上的长度摘要，只拼真的声明过的维度；两个都没有时返回空串，调用方据此不渲染。
 *
 * 标签由调用方本地化后传进来：本模块不持有文案。
 */
export function modelTokenSummary(
  model: Pick<DeclaredConnectionModel, "contextWindow" | "maxOutputTokens">,
  labels: { context: string; output: string },
): string {
  const parts: string[] = [];
  if (model.contextWindow !== undefined) {
    parts.push(`${formatTokenCount(model.contextWindow)} ${labels.context}`);
  }
  if (model.maxOutputTokens !== undefined) {
    parts.push(`${formatTokenCount(model.maxOutputTokens)} ${labels.output}`);
  }
  return parts.join(" · ");
}

/* ── 每模型启用开关（config.enabledModels） ───────────────────────────── */

/**
 * `modelName` 在这条连接上是否启用。`enabledModels` 沿用 `ProviderRegistry.enabledModels`
 * 服务生成时的裸名语义：空数组表示全部声明过的模型都启用，非空时才是白名单。开关必须按同一条
 * 规则推导状态，否则会出现界面显示已关闭、生成却照用的情况。
 */
export function isModelEnabled(enabledModels: readonly string[], modelName: string): boolean {
  return enabledModels.length === 0 || enabledModels.includes(modelName);
}

/**
 * 切换 `modelName` 之后新的 `enabledModels` 白名单；返回 null 表示这次切换不写任何值。
 * 两种情况返回 null：启用的模型本来就已经启用（空列表的「全部启用」状态也算），以及要关掉
 * 最后一个启用中的模型——空白名单的含义就是「全部启用」，所以「一个都不启用」表达不出来，
 * 调用方应当拦住这个开关，而不是写下一个语义会翻回「全部启用」的值。
 */
export function nextEnabledModels(
  enabledModels: readonly string[],
  declaredModelNames: readonly string[],
  modelName: string,
  enabled: boolean,
): string[] | null {
  const onSet = enabledModels.length === 0 ? declaredModelNames : enabledModels;
  if (enabled) {
    if (enabledModels.length === 0 || enabledModels.includes(modelName)) return null;
    return [...enabledModels, modelName];
  }
  if (!onSet.includes(modelName)) return null;
  const next = onSet.filter((name) => name !== modelName);
  return next.length > 0 ? next : null;
}

/** `modelName` 是否是这条连接唯一启用中的模型——是的话它不能关掉。 */
export function isLastEnabledModel(
  enabledModels: readonly string[],
  declaredModelNames: readonly string[],
  modelName: string,
): boolean {
  const onSet = enabledModels.length === 0 ? declaredModelNames : enabledModels;
  return onSet.includes(modelName) && onSet.length === 1;
}

/**
 * 个人连接编辑要发的 PUT body。
 *
 * body 里是完整定义加编辑器当时看到的 revision：定义只发一半会删掉没提到的字段；不带
 * revision 则并发编辑会被静默覆盖，而不是收到 `revision_conflict`（D-006 / D-008）。
 * 卡片不是可编辑的个人行时返回 null，调用方不应当发请求。
 */
export function personalDefinitionUpdate(
  card: ConnectionCard,
  models: readonly DeclaredConnectionModel[],
): { expectedRevision: number; definition: PersonalProviderDefinitionInput } | null {
  if (card.origin !== "personal" || card.revision === null) return null;
  const parsed = definitionInputSchema.safeParse({
    name: card.name,
    description: card.description,
    capabilities: card.capabilities,
    transport: card.transport,
    endpoints: card.endpoints,
    inputs: card.extraInputs,
    models: models.map((model) => ({
      kind: model.kind,
      modelName: model.modelName,
      name: model.name,
      ...(model.transport ? { transport: model.transport } : {}),
      ...(model.promptFormat ? { promptFormat: model.promptFormat } : {}),
      ...modelTokenFields(model),
    })),
  });
  return parsed.success ? { expectedRevision: card.revision, definition: parsed.data } : null;
}

/* ── 添加 / 编辑抽屉的草稿（D-003） ───────────────────────────────────── */

/** 添加抽屉的草稿。类别在整条流程里保持不变，编辑步骤只改其余字段。 */
export interface ConnectionDraft {
  /** 抽屉是从这个类别打开的——跨步骤都保留，不随步骤改。 */
  kind: ConnectionKind;
  name: string;
  /** 用户勾选的类别；协议不支持时会由 {@link draftBlockReason} 报错。 */
  capabilities: ConnectionKind[];
  transport: string;
  baseUrl: string;
  /** 只存在前端内存里，随创建请求一次性发出，从不回传。 */
  apiKey: string;
  /** 不支持自动发现时手填的模型 id。 */
  manualModels: { kind: ConnectionKind; modelName: string }[];
  /** 形状合法后就有值；重试沿用同一个 requestId 去重（D-006）。 */
  requestId: string;
}

/**
 * 协议字符串先过 `TransportKind` schema 再查矩阵：transport 常来自用户输入（草稿、定义 DTO），
 * 垃圾值在这里返回 false，而不是靠 as never 绕过类型检查静默通过。
 */
export function transportStringAllowsKind(transport: string, kind: ConnectionKind): boolean {
  const parsed = TransportKind.safeParse(transport);
  return parsed.success && transportAllowsKind(parsed.data, kind);
}

/** 某个协议可以服务的类别——抽屉的协议下拉只给这些。 */
export function selectableCapabilities(transport: string): ConnectionKind[] {
  return CONNECTION_KINDS.filter((kind) => transportStringAllowsKind(transport, kind));
}

/**
 * 草稿转成创建请求的 definition；形状不合法时返回 null，调用方应提示缺项而不是照发。
 * 这里刻意不带端点与输入项，它们由 `buildPersonalProviderDefinition` 在服务端补齐。
 */
export function toDefinitionInput(draft: ConnectionDraft): PersonalProviderDefinitionInput | null {
  const parsed = definitionInputSchema.safeParse({
    name: draft.name,
    description: "",
    capabilities: draft.capabilities,
    transport: draft.transport,
    models: draft.manualModels,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * 草稿为什么暂时不能保存，返回稳定的原因码；null 表示可以保存。原因码由调用方翻成文案，
 * 对应 D-003 的「草稿不完整要解释缺项」——保存按钮从不只显示禁用而不给理由。
 * 检查顺序固定：名称 → 类别 → 协议 → baseUrl → 类别与协议矛盾。
 */
export function draftBlockReason(draft: ConnectionDraft): string | null {
  if (draft.name.trim().length === 0) return "name_required";
  if (draft.capabilities.length === 0) return "capabilities_required";
  if (!draft.transport) return "transport_required";
  if (draft.baseUrl.trim().length === 0) return "base_url_required";
  // 类别与协议矛盾：所选协议服务不了某个已勾选类别。
  const contradictory = draft.capabilities.filter(
    (kind) => !transportStringAllowsKind(draft.transport, kind),
  );
  if (contradictory.length > 0) return "transport_kind_mismatch";
  return null;
}

/**
 * 草稿里的模型 id 是否已被另一条连接以「另一个类别」占用，返回占用它的那条记录；没有冲突返回
 * null。同一个 id 挂在同一类别下不算冲突（D-002）。
 */
export function findDuplicateModel(
  draft: ConnectionDraft,
  existing: readonly { providerId: string; kind: ConnectionKind; modelName: string }[],
): { kind: ConnectionKind; modelName: string } | null {
  for (const model of draft.manualModels) {
    const clash = existing.find(
      (row) => row.modelName === model.modelName && row.kind !== model.kind,
    );
    if (clash) return { kind: clash.kind, modelName: clash.modelName };
  }
  return null;
}

/**
 * 某个类别的空白草稿，切换类别时不会继承上一条草稿的状态。
 * `models` 用于从添加模板打开时预填模型列表。
 */
export function emptyDraft(
  kind: ConnectionKind,
  transport: string,
  models: readonly { kind: ConnectionKind; modelName: string }[] = [],
): ConnectionDraft {
  return {
    kind,
    name: "",
    capabilities: [kind],
    transport,
    baseUrl: "",
    apiKey: "",
    manualModels: models.map((model) => ({ ...model })),
    requestId: newRequestId(),
  };
}

/**
 * 添加表单的模型列表按每行一个模型 id 解析。解析放在这里，是为了让去空白、去重和
 * 200 条上限（`CONNECTION_MAX_MODELS`）不依赖 DOM 就能测：同一个 id 写两行算一个模型，
 * 只有空白的行直接丢掉。
 */
export function parseModelLines(
  text: string,
  kind: ConnectionKind,
): { kind: ConnectionKind; modelName: string }[] {
  const seen = new Set<string>();
  const out: { kind: ConnectionKind; modelName: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const modelName = raw.trim();
    if (!modelName || seen.has(modelName)) continue;
    seen.add(modelName);
    out.push({ kind, modelName });
    if (out.length >= CONNECTION_MAX_MODELS) break;
  }
  return out;
}

/** 生成创建请求的幂等键；重试沿用同一个值，服务端据此去重。 */
function newRequestId(): string {
  return globalThis.crypto.randomUUID();
}

/** 复用共享的创建 body schema，表单因此不会和 API 漂移。 */
const definitionInputSchema = CreatePersonalProviderBodySchema.shape.definition;

/** 分类视图共用的查询 hook；只有个人范围一条 query，不存在项目维度。 */
export function useConnectionsQuery() {
  return useQuery({
    queryKey: ["connections-classified", "user"],
    queryFn: () => api<ConnectionsResponse>("/api/me/providers"),
  });
}

/** 类别标签：value 保持稳定的 key，只把 label 本地化。 */
export function connectionKindLabel(kind: ConnectionKind, t: (key: string) => string): string {
  return t(`connectionKind_${kind}`);
}

/** 协议名走本地化标签；查不到时原样返回协议 id。 */
export function transportLabel(transport: string, t: (key: string) => string): string {
  return t(`connectionsTransport_${transport}`);
}

/** 把词条表包成「给类别取标签」的函数，缺失的 key 原样返回，便于发现漏翻。 */
export function useConnectionKindLabels() {
  const { t } = useI18n();
  return (kind: ConnectionKind) => connectionKindLabel(kind, (key) => dictLookup(t, key) ?? key);
}

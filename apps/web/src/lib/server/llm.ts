/**
 * LLM 调用的统一入口：解析文本模型与凭证，挂上审计、用量、遥测与计费，再把调用交给 AI SDK 客户端。
 *
 * 数据通道：provider 配置行（按 owner 折叠层级：个人连接 → 系统连接）+ 可见 provider 定义
 * → `resolveTextLlm` / `resolveTextModelCandidate` → `AiSdkClient`（`@muvka/agent`）→ provider。
 * 每次调用的用量写进 `usage` 表，完整输入输出写审计，长输出与超时另写诊断日志（`llmDiagnostics`）。
 * 调用契约（D-022）：`purpose` 缺省 `worker_text`，超时与单次输出上限取自 `DEFAULT_LLM_POLICIES[purpose]`；
 *   实际输出上限取「请求值、provider 能力位、用途上限」三者最小（`clampOutputTokens`）；
 *   `abortSignal` 由调用方给，策略超时与调用方取消都接到它上面，没给的调用只能等策略超时。
 * 计费：只有带项目时才走 `withCreditCharge` 预留；模型与凭证在调用开始时解析一次，预留、审计与
 *   结算共用同一份快照，异步改配置不会把费用记到另一个 provider 上。
 * 不变量：禁止隐藏层——每一层默认都必须是用户可见、可主动改写、可清除的显式选择（项目覆盖在
 *   智能体面板回显，个人默认在设置页回显）；覆盖行指向的连接失效时硬失败，不静默回退。
 *   见 docs/fixlog/2026-10-07-项目级模型覆盖.md 与 docs/fixlog/20260622-模型解析折叠为单一全局默认.md。
 */
import {
  type AgentProviderOptions,
  AiSdkClient,
  DEFAULT_LLM_POLICIES,
  type LlmCallInput,
  type LlmClient,
  LlmExecutionError,
  type LlmLifecycleEvent,
  type LlmResponse,
  type LlmResponsePerformance,
  type LlmStreamHandlers,
  clampOutputTokens,
  errorCodeForFinishReason,
  providerErrorAllowsRetry,
  retryDecision,
} from "@muvka/agent";
import { type DbTransaction, type MuvkaDb, materializeForProvider, modelBindings } from "@muvka/db";
import { resolveTextModel } from "@muvka/providers";
import {
  type ProviderConfig,
  type ProviderDef,
  TEXT_GENERATION_TOKEN_LIMIT,
  newId,
} from "@muvka/shared";
import type { LanguageModel } from "ai";
import { and, eq, isNull } from "drizzle-orm";
import { auditOwner } from "./audit/auditOwner";
import { withCreditCharge } from "./commerce";
import { recordLlmTimeoutDiagnostic, recordLongLlmOutput } from "./llmDiagnostics";
import {
  encodeModelRef as encodeModelRefLeaf,
  parseModelRef as parseModelRefLeaf,
} from "./modelRef";
import { providerPolicyFetch } from "./outboundPolicy";
import { ownerDefaultModelSource, ownerDefaultUnavailable } from "./personalModels";
import { projectModelOverrideRef } from "./projectModelOverride";
import {
  type ProviderConfigTier,
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "./providerConfigResolution";
import { visibleProviderDefinitions } from "./providerDefinitions";
import {
  type ProviderSkillSourceForUpload,
  anthropicSkillProviderOptions,
  resolveProviderSkillReference,
} from "./providerReferences";
import { runWithLocalEndpointLease } from "./schedulerPolicy";
import { hydrateProviderConfig } from "./secrets";
import { type TelemetryStatus, telemetryOwner } from "./telemetry/telemetryOwner";
import { recordTextUsage } from "./usage";

/** 一次文本调用的解析结果：可用的语言模型、provider 定义与生效配置、实际模型名与凭证层。 */
export interface ResolvedText {
  model: LanguageModel;
  providerDef: ProviderDef;
  providerConfig: ProviderConfig;
  providerId: string;
  modelName: string;
  /** provider 声明的单次输出上限（token）；解析不到能力位时取 `TEXT_GENERATION_TOKEN_LIMIT`。 */
  maxOutputTokens: number;
  /** 这次调用实际用了谁的凭证，用于向用户解释决策（D1-D3）。 */
  matchedTier: ProviderConfigTier;
}

/** 解析过程中的候选：provider 定义 + 生效配置 + 命中的模型名。 */
interface TextModelCandidate {
  def: ProviderDef;
  config: ProviderConfig;
  modelName: string;
  providerId: string;
}

/** 打包 `providerId::modelName`；实现见 `modelRef.ts`，这里只做对外转发。 */
export function encodeModelRef(providerId: string, modelName: string): string {
  return encodeModelRefLeaf(providerId, modelName);
}

/** 拆开模型引用；语义见 `modelRef.ts` 的 `parseModelRef`。 */
function parseModelRef(modelRef?: string | null): {
  providerId: string | null;
  modelName: string | null;
} {
  return parseModelRefLeaf(modelRef);
}

/**
 * 在已启用的连接里挑一个能跑文本模型的候选，`configs` 的顺序即优先级。
 *
 * 命中顺序：引用里带 providerId（要求该定义提供 text 模型，模型名也必须给全）→ 按模型名在已启用
 * 连接里找定义声明过或 `enabledModels` 命中的 → 只有一个已启用文本 provider 时接受任意动态模型名
 * → 第一个已启用 provider 的首个 text 模型。返回 null 表示选不出来，调用方据此报「未配置模型」
 * 或 `connection_unavailable`，不得静默换到别的 provider。
 *
 * 无 providerId 且要猜模型名时不猜：多个已启用 provider 下返回 null，避免把请求发给错误的服务。
 */
export function resolveTextModelCandidate(
  configs: ProviderConfig[],
  defs: ProviderDef[],
  modelRef?: string | null,
): TextModelCandidate | null {
  const requested = parseModelRef(modelRef);
  const enabled = configs
    .map((config) => {
      const def = defs.find((p) => p.id === config.providerId);
      if (!def || def.models.every((m) => m.kind !== "text")) return null;
      return { def, config };
    })
    .filter((entry): entry is { def: ProviderDef; config: ProviderConfig } => !!entry);

  if (requested.providerId) {
    const entry = enabled.find((candidate) => candidate.def.id === requested.providerId);
    if (!entry || !requested.modelName) return null;
    return {
      def: entry.def,
      config: entry.config,
      providerId: entry.def.id,
      modelName: requested.modelName,
    };
  }

  if (requested.modelName) {
    for (const entry of enabled) {
      const match = entry.def.models.find(
        (m) => m.kind === "text" && m.modelName === requested.modelName,
      );
      if (match) {
        return {
          def: entry.def,
          config: entry.config,
          providerId: entry.def.id,
          modelName: match.modelName,
        };
      }
      if (entry.config.enabledModels.includes(requested.modelName)) {
        return {
          def: entry.def,
          config: entry.config,
          providerId: entry.def.id,
          modelName: requested.modelName,
        };
      }
    }

    if (enabled.length === 1) {
      const [entry] = enabled;
      if (!entry) return null;
      return {
        def: entry.def,
        config: entry.config,
        providerId: entry.def.id,
        modelName: requested.modelName,
      };
    }
    return null;
  }

  const first = enabled[0];
  const firstTextModel = first?.def.models.find((m) => m.kind === "text");
  if (!first || !firstTextModel) return null;
  return {
    def: first.def,
    config: first.config,
    providerId: first.def.id,
    modelName: firstTextModel.modelName,
  };
}

/**
 * 按项目解析要用的文本模型与凭证。凭证层按项目 owner 取：个人连接优先，回退系统共享连接
 * （见 docs/designs/2026-08-20-用户绑定LLM连接隔离.md）；模型名匹配到哪个 provider 就用哪个，
 * 没给模型名时取第一个已启用 provider 的首个文本模型。
 *
 * 解析不出来会抛错而不是回退到别的 provider：用户显式默认的连接失效时抛 `connection_unavailable`，
 * 否则抛「没有可用文本模型」的中文提示（文案直接给用户看）。
 */
export function resolveTextLlm(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  modelName?: string | null,
): ResolvedText {
  return resolveTextLlmForOwner(db, resolveOwnerIdForProject(db, projectId), modelName);
}

/**
 * {@link resolveTextLlm} 的 owner 版，给直接知道归属用户、拿不到项目的功能用
 * （例如私人作用域的创作会话，作用域带 `ownerUserId` 但没有 projectId）。
 * `ownerId` 可以是 null（归属未知），此时可见性等同于项目不存在，只看系统层。
 */
export function resolveTextLlmForOwner(
  db: MuvkaDb | DbTransaction,
  ownerId: string | null,
  modelName?: string | null,
): ResolvedText {
  const tiered = enabledProviderConfigsForOwner(db, ownerId);
  const tierByProvider = new Map(tiered.map((entry) => [entry.config.providerId, entry.tier]));
  const match = resolveTextModelCandidate(
    tiered.map((entry) => ({
      ...hydrateProviderConfig(entry.config),
      lastTestAt: null,
      lastTestOk: null,
    })),
    // 定义按 owner 解析（D-005）：用户自己登记的文本模型是一等候选，别人的定义永远不可见、
    // 因此永远不会被选中。
    visibleProviderDefinitions(db, ownerId),
    modelName,
  );
  if (match) {
    const capability =
      match.def.models.find(
        (model) => model.kind === "text" && model.modelName === match.modelName,
      ) ?? match.def.models.find((model) => model.kind === "text");
    return {
      model: resolveTextModel(
        match.def,
        match.config,
        match.modelName,
        providerPolicyFetch,
        materializeForProvider,
      ),
      providerDef: match.def,
      providerConfig: match.config,
      providerId: match.providerId,
      modelName: match.modelName,
      maxOutputTokens:
        capability?.kind === "text" ? capability.maxOutputTokens : TEXT_GENERATION_TOKEN_LIMIT,
      matchedTier: tierByProvider.get(match.providerId) ?? "system",
    };
  }
  if (ownerDefaultUnavailable(db, ownerId, "text", modelName)) {
    throw new Error(
      "connection_unavailable: your selected default model's connection is disabled or deleted — re-enable it or pick another default in Settings",
    );
  }
  throw new Error(
    "No enabled text model. Open Settings → Model Connections, enable a text provider (e.g. DeepSeek) and add your API key.",
  );
}

/**
 * 一个文本模型 ref 对项目 owner 当前是否可解析（连接已启用且能命中该 ref）。
 *
 * 入队路由的提交前预检用：解析不出的 ref 入队后只会以 `connection_unavailable` 秒失败，
 * 与其让任务中心堆一排必死任务，不如在提交时就 409 给出可行动的错误。
 * 只做静态解析（连接启用状态 + 定义/模型名能对上），不发探测请求；真正的请求期失败仍归 worker。
 */
export function textModelRefAvailable(db: MuvkaDb, projectId: string, modelRef: string): boolean {
  const ownerId = resolveOwnerIdForProject(db, projectId);
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) => ({
    ...hydrateProviderConfig(entry.config),
    lastTestAt: null,
    lastTestOk: null,
  }));
  return (
    resolveTextModelCandidate(configs, visibleProviderDefinitions(db, ownerId), modelRef) !== null
  );
}

/**
 * 首选文本模型：项目显式覆盖（智能体面板选择，`projectModelOverride`）→ 全局默认绑定
 * （设置 → 模型服务）→ 第一个已启用的 provider。
 *
 * 原来的项目级 `projects.defaultTextModel` 层已删除：它是设置页暗中遗留的隐藏层，会静默压过
 * 全局默认，导致换了全局文本模型不生效、对话还会中途换 provider。现在的项目覆盖是显式的：
 * 由用户在项目面板里主动选择、面板实时回显、可一键清除（2026-10-07 用户决策「任务跟随面板
 * 选择」）。会话级的逐轮覆盖仍只存在于 agent 对话选择器里，从不持久化成项目默认。
 *
 * `projectId` 用于定位项目覆盖行与解析凭证层（个人连接 → 系统回退）。
 */
export function defaultTextModelName(
  db: MuvkaDb | DbTransaction,
  projectId: string,
): string | undefined {
  const override = projectModelOverrideRef(db, projectId, "text");
  if (override) return override;
  return defaultTextModelNameForOwner(db, resolveOwnerIdForProject(db, projectId));
}

/**
 * {@link defaultTextModelName} 的 owner 版，给直接知道归属用户的调用方用（例如私人创作会话，
 * 见 {@link resolveTextLlmForOwner}）。凡是要「用户实际配置的默认文本模型」而不是「碰巧排第一的
 * 已启用 provider」的调用方，都必须先经过这里拿到 ref 再调 {@link resolveTextLlmForOwner}；
 * 不传 ref 会静默丢掉全局默认绑定（D-004）。
 */
export function defaultTextModelNameForOwner(
  db: MuvkaDb | DbTransaction,
  ownerId: string | null,
): string | undefined {
  // 用户显式默认优先，且原样返回：它的连接没了就必须以 connection_unavailable 失败，
  // 而不是悄悄消耗付费的官方源（D-004）。项目显式覆盖在 {@link defaultTextModelName} 里、
  // 调到这里之前就已短路返回。
  const explicit = ownerDefaultModelSource(db, ownerId, "text");
  if (explicit) return explicit.ref;
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) => ({
    ...entry.config,
    lastTestAt: null,
    lastTestOk: null,
  }));
  const resolveEnabledRef = (modelRef?: string | null): string | undefined => {
    const match = resolveTextModelCandidate(
      configs,
      visibleProviderDefinitions(db, ownerId),
      modelRef,
    );
    return match ? encodeModelRef(match.providerId, match.modelName) : undefined;
  };

  const binding = db
    .select()
    .from(modelBindings)
    .where(
      and(
        eq(modelBindings.kind, "text"),
        eq(modelBindings.slot, "default"),
        isNull(modelBindings.projectId),
      ),
    )
    .get();
  const bindingDefault = resolveEnabledRef(
    binding ? encodeModelRef(binding.providerId, binding.modelName) : undefined,
  );
  return bindingDefault ?? resolveEnabledRef();
}

/**
 * 单次文本调用的用量上限估算：每个输入字符按一个 token 算（CJK 最坏情况，分词器在自然文本上不会
 * 超过），再加上截断后的输出上限。
 *
 * 这个数字只是预授权额度，不是账单；实际用量以 provider 返回的 usage 结算。
 */
function estimateTextMaxUnits(input: LlmCallInput, maxOutputTokens: number): number {
  let chars = input.system?.length ?? 0;
  for (const message of input.messages) {
    if (typeof message.content === "string") chars += message.content.length;
    else if (message.content) chars += JSON.stringify(message.content).length;
    if (message.files) chars += JSON.stringify(message.files).length;
  }
  for (const tool of input.tools ?? []) {
    chars += (tool.description?.length ?? 0) + JSON.stringify(tool.parameters ?? {}).length;
  }
  return chars + maxOutputTokens;
}

/**
 * 从 provider 返回的 usage 算实际消耗（prompt + completion，按平台统一价目），
 * provider 侧的输入/输出/缓存美元明细另记。
 *
 * usage 缺失或全为 0 都算未知，返回 null——不能按零消耗入账。
 */
function actualTextUnits(response: LlmResponse): number | null {
  const usage = response.usage;
  if (!usage) return null;
  const total = (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  return total;
}

/**
 * agent 会话用的 `LlmClient`：桥到 AI SDK，并把每次调用的 token 用量记进统一用量表。
 * `innerOverride` 供测试替换 provider 传输层。
 *
 * 模型解析：默认按 `projectId` 走 {@link resolveTextLlm}；`resolveOverride` 给「按 owner 而非项目
 * 解析」的调用方（例如私人创作会话——凭证按 owner，但没有可计费的项目，`projectId` 保持空串，
 * 调用不计费）。`stream` 不接受覆盖，固定按项目解析。
 */
export function buildRecordingLlmClient(
  db: MuvkaDb,
  projectId: string,
  source: string,
  innerOverride?: LlmClient,
  /**
   * 可选的模型解析覆盖：给按 owner 而不是按上面的 `projectId` 解析模型的调用方（例如私人创作
   * 会话——凭证按 owner，但没有项目可计费，`projectId` 保持 `""`，调用不计费）。入参是本轮请求的
   * 模型 ref；缺省走项目级的 `resolveTextLlm`。
   */
  resolveOverride?: (modelName?: string | null) => ResolvedText,
): LlmClient {
  const inner =
    innerOverride ?? new AiSdkClient((modelName) => resolveTextLlm(db, projectId, modelName).model);

  /**
   * 一次执行外面的官方额度预留/结算（D-007）。模型与凭证由调用方解析一次，计费输入取自同一份快照，
   * 所以异步配置变更不可能把费用记到实际没调用的 provider 上。个人连接与不限量管理员不预留
   * （`withCreditCharge` 在这种情况下直接放行）。
   */
  const runBilled = <T>(
    resolved: ResolvedText,
    input: LlmCallInput,
    execute: () => Promise<T>,
    actualUnits: (value: T) => number | null,
  ): Promise<T> => {
    // 没有项目的系统内部调用（例如 ComfyUI 适配）没有可计费归属，和不限量管理员一样不计费。
    if (!projectId) return execute();
    const purpose = input.purpose ?? "worker_text";
    return withCreditCharge(
      db,
      {
        projectId,
        providerId: resolved.providerId,
        model: resolved.modelName,
        kind: "text",
        personal: resolved.matchedTier === "user",
        requestId: newId("req"),
        maxUnits: estimateTextMaxUnits(
          input,
          clampOutputTokens(input.maxOutputTokens, resolved.maxOutputTokens, purpose),
        ),
        configFingerprint: resolved.providerConfig.id,
      },
      execute,
      actualUnits,
    );
  };

  /**
   * 记录一轮成功的模型调用：用量、完整输入输出的审计事件、遥测、长输出诊断。
   * 任何一步失败都不得冒出去影响调用路径，逐段兜住。
   */
  const record = (
    resolved: ResolvedText,
    input: LlmCallInput,
    response: LlmResponse,
    telemetry: ModelTelemetryTiming,
    lifecyclePerformance: LifecyclePerformanceSnapshot,
  ) => {
    try {
      const purpose = input.purpose ?? "worker_text";
      const maxOutputTokens = clampOutputTokens(
        input.maxOutputTokens,
        resolved.maxOutputTokens,
        purpose,
      );
      recordTextUsage(db, {
        projectId,
        source,
        providerId: resolved.providerId,
        model: resolved.modelName,
        purpose,
        maxOutputTokens,
        timeoutMs: DEFAULT_LLM_POLICIES[purpose].timeoutMs,
        finishReason: response.finishReason ?? null,
        errorCode: response.finishReason ? errorCodeForFinishReason(response.finishReason) : null,
        usage: response.usage,
      });
    } catch {
      // 用量记账绝不允许打断调用路径
    }
    // 一轮模型调用的全量审计：完整输入 + 完整输出，这样 `length` 截断时每个已产出的
    // token 都留档，不会丢。
    auditOwner.event("model_call", {
      source,
      providerId: resolved.providerId,
      model: resolved.modelName,
      matchedTier: resolved.matchedTier,
      purpose: input.purpose ?? "worker_text",
      finishReason: response.finishReason ?? null,
      errorCode: response.finishReason ? errorCodeForFinishReason(response.finishReason) : null,
      truncated: response.finishReason === "length",
      usage: response.usage,
      inputSystem: input.system,
      inputMessages: input.messages,
      inputToolNames: input.tools.map((t) => t.name),
      outputText: response.text,
      outputReasoning: response.reasoning ?? null,
      outputToolCalls: response.toolCalls,
    });
    recordModelTelemetry({
      resolved,
      input,
      response,
      source,
      projectId,
      status: "completed",
      timing: telemetry,
      lifecyclePerformance,
    });
    recordLongLlmOutput({
      projectId,
      source,
      providerId: resolved.providerId,
      modelName: resolved.modelName,
      input,
      maxOutputTokens: clampOutputTokens(
        input.maxOutputTokens,
        resolved.maxOutputTokens,
        input.purpose ?? "worker_text",
      ),
      receivedText: response.text,
      response,
    });
  };
  /** 记录一轮失败的调用：用量按零产出记、审计带错误码，遥测区分取消与失败。 */
  const recordFailure = (
    resolved: ResolvedText,
    input: LlmCallInput,
    error: LlmExecutionError,
    telemetry: ModelTelemetryTiming,
    lifecyclePerformance: LifecyclePerformanceSnapshot,
  ) => {
    try {
      const purpose = input.purpose ?? "worker_text";
      recordTextUsage(db, {
        projectId,
        source,
        providerId: resolved.providerId,
        model: resolved.modelName,
        purpose,
        maxOutputTokens: clampOutputTokens(
          input.maxOutputTokens,
          resolved.maxOutputTokens,
          purpose,
        ),
        timeoutMs: DEFAULT_LLM_POLICIES[purpose].timeoutMs,
        finishReason: null,
        errorCode: error.code,
        usage: { promptTokens: 0, completionTokens: 0 },
      });
    } catch {
      // 失败审计不得替换掉原始执行错误
    }
    // 失败的一轮也要留档：触发失败的输入、以及 `output_limit` 时已截断的部分都要保住。
    auditOwner.event("model_call", {
      source,
      providerId: resolved.providerId,
      model: resolved.modelName,
      matchedTier: resolved.matchedTier,
      purpose: input.purpose ?? "worker_text",
      finishReason: null,
      errorCode: error.code,
      truncated: error.code === "output_limit",
      error: error.message,
      inputSystem: input.system,
      inputMessages: input.messages,
      inputToolNames: input.tools.map((t) => t.name),
      outputText: null,
    });
    recordModelTelemetry({
      resolved,
      input,
      source,
      projectId,
      status: error.code === "cancelled" ? "cancelled" : "failed",
      timing: telemetry,
      errorCode: error.code,
      lifecyclePerformance,
    });
  };

  return {
    async call(input) {
      const resolved = resolveOverride
        ? resolveOverride(input.model)
        : resolveTextLlm(db, projectId, input.model);
      const prepared = await prepareProviderSkillUploadOptions(
        db,
        withResolvedModelRef(input, resolved),
        resolved,
      );
      const collector = createLifecyclePerformanceCollector();
      const audited = withLifecycleAudit(prepared, resolved, source, collector);
      const timing = createModelTelemetryTiming();
      const response = await runWithLocalEndpointLease(
        resolved.providerId,
        () =>
          runBilled(
            resolved,
            audited,
            () =>
              executeTextCall(
                audited,
                resolved,
                (prepared) => inner.call(prepared),
                (completed) => record(resolved, audited, completed, timing, collector.snapshot()),
                (error) => recordFailure(resolved, audited, error, timing, collector.snapshot()),
                { projectId, source, partialText: () => "" },
              ),
            actualTextUnits,
          ),
        { signal: input.abortSignal },
      );
      response.performance = mergePerformance(collector.snapshot(), timing.snapshot());
      return response;
    },
    async stream(input, handlers) {
      const resolved = resolveTextLlm(db, projectId, input.model);
      const prepared = await prepareProviderSkillUploadOptions(
        db,
        withResolvedModelRef(input, resolved),
        resolved,
      );
      const collector = createLifecyclePerformanceCollector();
      const audited = withLifecycleAudit(prepared, resolved, source, collector);
      const timing = createModelTelemetryTiming();
      let partialText = "";
      // 包一层回调：累计已产出的文本供超时诊断使用，并把首个增量时刻记进计时器
      // （`timeToFirstOutputMs` 只用第一次）。
      const observedHandlers: LlmStreamHandlers = {
        onToolInputStart(event) {
          timing.markFirstOutput();
          handlers.onToolInputStart?.(event);
        },
        onToolInputDelta(event) {
          timing.markFirstOutput();
          handlers.onToolInputDelta?.(event);
        },
        onTextDelta(delta) {
          partialText += delta;
          timing.markFirstOutput();
          handlers.onTextDelta?.(delta);
        },
        onReasoningDelta(delta) {
          timing.markFirstOutput();
          handlers.onReasoningDelta?.(delta);
        },
        onActivity() {
          timing.markFirstOutput();
          handlers.onActivity?.();
        },
      };
      const response = await runWithLocalEndpointLease(
        resolved.providerId,
        () =>
          runBilled(
            resolved,
            audited,
            () =>
              executeTextCall(
                audited,
                resolved,
                (prepared) => {
                  if (!inner.stream) throw new Error("stream_unsupported");
                  return inner.stream(prepared, observedHandlers);
                },
                (completed) => record(resolved, audited, completed, timing, collector.snapshot()),
                (error) => recordFailure(resolved, audited, error, timing, collector.snapshot()),
                { projectId, source, partialText: () => partialText },
              ),
            actualTextUnits,
          ),
        { signal: input.abortSignal },
      );
      response.performance = mergePerformance(collector.snapshot(), timing.snapshot());
      return response;
    },
  };
}

/**
 * 给输入套一层生命周期事件观察：每条事件写审计、喂给性能采集器，再原样转发给调用方的回调。
 * 审计是旁观者，出错也不能影响模型调用。
 */
function withLifecycleAudit(
  input: LlmCallInput,
  resolved: ResolvedText,
  source: string,
  collector: ReturnType<typeof createLifecyclePerformanceCollector>,
): LlmCallInput {
  return {
    ...input,
    onLifecycleEvent(event: LlmLifecycleEvent) {
      try {
        auditOwner.event("model_lifecycle", {
          source,
          providerId: resolved.providerId,
          model: resolved.modelName,
          purpose: event.purpose ?? input.purpose ?? "worker_text",
          lifecycleSummary: event,
        });
      } catch {
        // 审计只是旁观者，不得影响模型调用路径
      }
      collector.observe(event);
      input.onLifecycleEvent?.(event);
    },
  };
}

/**
 * 调用前处理 provider 侧 skill 上传：只有在 provider 支持「引用式 skill」（Anthropic container）时
 * 才改写输入，其余情况原样返回。
 *
 * 上传走 `resolveProviderSkillReference`，拿到引用后合并进 `providerOptions`；本地 skill 仍走原有
 * 注入路径。`options.upload` 供测试替换上传实现。
 */
export async function prepareProviderSkillUploadOptions(
  db: MuvkaDb,
  input: LlmCallInput,
  resolved: ResolvedText,
  options: {
    upload?: Parameters<typeof resolveProviderSkillReference>[0]["upload"];
  } = {},
): Promise<LlmCallInput> {
  const skill = providerSkillSourceForUpload(input.activeSkill);
  if (!skill) return input;

  const result = await resolveProviderSkillReference({
    db,
    providerDef: resolved.providerDef,
    providerConfig: resolved.providerConfig,
    modelName: resolved.modelName,
    skill,
    upload: options.upload,
  });
  if (result.mode !== "provider_reference") return input;

  const providerOptions = anthropicSkillProviderOptions([result]);
  if (!providerOptions) return input;
  return {
    ...input,
    providerOptions: mergeProviderOptions(input.providerOptions, providerOptions),
  };
}

/**
 * 把会话里的 activeSkill 收窄成可上传的形态：缺 `md5`、`rootDir` 或 `files` 时返回 null
 * （旧数据或未落盘的工作副本），调用方按「无需上传」处理。
 */
function providerSkillSourceForUpload(
  skill: LlmCallInput["activeSkill"],
): ProviderSkillSourceForUpload | null {
  if (!skill) return null;
  if (!skill.md5 || !skill.rootDir || !Array.isArray(skill.files)) return null;
  return {
    name: skill.name,
    md5: skill.md5,
    rootDir: skill.rootDir,
    files: skill.files,
  };
}

/** 合并两边的 providerOptions：同一 provider 下按 key 覆盖，extra 的键优先。 */
function mergeProviderOptions(
  base: AgentProviderOptions | undefined,
  extra: AgentProviderOptions,
): AgentProviderOptions {
  const merged: AgentProviderOptions = { ...(base ?? {}) };
  for (const [provider, options] of Object.entries(extra)) {
    merged[provider] = { ...(merged[provider] ?? {}), ...options };
  }
  return merged;
}

/** 一轮调用的计时器：总时长与首字时间；`markFirstOutput` 只认第一次调用。 */
interface ModelTelemetryTiming {
  readonly startedAt: number;
  markFirstOutput(): void;
  snapshot(): {
    durationMs: number;
    timeToFirstOutputMs: number | null;
  };
}

/** 建一个调用计时器：`timeToFirstOutputMs` 取第一次输出的时刻，没出过输出则是 null。 */
function createModelTelemetryTiming(): ModelTelemetryTiming {
  const startedAt = Date.now();
  let firstOutputAt: number | null = null;
  return {
    startedAt,
    markFirstOutput() {
      firstOutputAt ??= Date.now();
    },
    snapshot() {
      const endedAt = Date.now();
      return {
        durationMs: Math.max(0, endedAt - startedAt),
        timeToFirstOutputMs: firstOutputAt === null ? null : Math.max(0, firstOutputAt - startedAt),
      };
    },
  };
}

/** 一轮调用的生命周期耗时；null 表示这一轮没有该指标（不是 0）。 */
export interface LifecyclePerformanceSnapshot {
  stepDurationMs: number | null;
  toolDurationMs: number | null;
}

/** 把生命周期耗时与本地计时合并成响应上的 `performance` 字段，供 agent 会话读取。 */
function mergePerformance(
  lifecycle: LifecyclePerformanceSnapshot,
  timing: { durationMs: number; timeToFirstOutputMs: number | null },
): LlmResponsePerformance {
  return {
    stepDurationMs: lifecycle.stepDurationMs,
    toolDurationMs: lifecycle.toolDurationMs,
    timeToFirstOutputMs: timing.timeToFirstOutputMs,
  };
}

/**
 * 收集 SDK 生命周期事件里的步/工具耗时，供响应汇总。
 *
 * 只认有限且非负的数值：坏值直接忽略、保留上一次的好值；事件负载结构漂移也不能抛出去影响调用。
 * 没观察到就返回 null，表示「未知」而不是 0。
 */
export function createLifecyclePerformanceCollector(): {
  observe(event: LlmLifecycleEvent): void;
  snapshot(): LifecyclePerformanceSnapshot;
} {
  let stepDurationMs: number | null = null;
  let toolDurationMs: number | null = null;
  return {
    observe(event) {
      try {
        const performance = event.performance;
        if (!performance) return;
        if (
          typeof performance.stepDurationMs === "number" &&
          Number.isFinite(performance.stepDurationMs)
        ) {
          stepDurationMs = Math.max(0, performance.stepDurationMs);
        }
        if (
          typeof performance.toolDurationMs === "number" &&
          Number.isFinite(performance.toolDurationMs)
        ) {
          toolDurationMs = Math.max(0, performance.toolDurationMs);
        }
      } catch {
        // 观察者隔离：生命周期负载漂移绝不能打断调用
      }
    },
    snapshot() {
      return { stepDurationMs, toolDurationMs };
    },
  };
}

/**
 * 把一轮调用的结果写进遥测：耗时、首字时间、吞吐、token 明细、结束原因与错误码，
 * 并挂上当前的 trace（会话/任务/链路 id）便于串联。
 *
 * 取消与失败状态由调用方传入，本函数不再自行推断。
 */
function recordModelTelemetry(input: {
  resolved: ResolvedText;
  input: LlmCallInput;
  source: string;
  projectId: string;
  status: TelemetryStatus;
  timing: ModelTelemetryTiming;
  response?: LlmResponse;
  errorCode?: string | null;
  lifecyclePerformance: LifecyclePerformanceSnapshot;
}): void {
  const trace = auditOwner.currentTrace();
  const timing = input.timing.snapshot();
  const completionTokens = input.response?.usage.completionTokens ?? 0;
  const outputTokensPerSecond =
    timing.durationMs > 0 && completionTokens > 0
      ? completionTokens / (timing.durationMs / 1000)
      : null;
  telemetryOwner.recordModelCall({
    projectId: input.projectId,
    sessionId: trace?.sessionId ?? null,
    taskId: trace?.taskId ?? null,
    traceId: trace?.id ?? null,
    source: input.source,
    providerId: input.resolved.providerId,
    model: input.resolved.modelName,
    purpose: input.input.purpose ?? "worker_text",
    status: input.status,
    durationMs: timing.durationMs,
    timeToFirstOutputMs: timing.timeToFirstOutputMs,
    outputTokensPerSecond,
    promptTokens: input.response?.usage.promptTokens ?? 0,
    completionTokens,
    cacheReadTokens: input.response?.usage.cacheReadTokens ?? 0,
    cacheWriteTokens: input.response?.usage.cacheWriteTokens ?? 0,
    finishReason: input.response?.finishReason ?? null,
    errorCode: input.errorCode ?? null,
    toolCount: input.response?.toolCalls.length ?? input.input.tools.length,
    maxOutputTokens: clampOutputTokens(
      input.input.maxOutputTokens,
      input.resolved.maxOutputTokens,
      input.input.purpose ?? "worker_text",
    ),
    timeoutMs: DEFAULT_LLM_POLICIES[input.input.purpose ?? "worker_text"].timeoutMs,
    payload: {
      sdk: "ai@7",
      traceKind: trace?.kind ?? null,
      ...(input.lifecyclePerformance.stepDurationMs !== null
        ? { stepDurationMs: input.lifecyclePerformance.stepDurationMs }
        : {}),
      ...(input.lifecyclePerformance.toolDurationMs !== null
        ? { toolDurationMs: input.lifecyclePerformance.toolDurationMs }
        : {}),
    },
  });
}

/**
 * 调用方没指定模型时，把实际解析到的 `provider::model` 写回 input。
 * 下游（`AiSdkClient` 的 Qwen 兼容分支、提供方能力判定）只看 `input.model`；不回填的话，
 * 走项目默认文本模型的调用会被当成「非 Qwen」，不关思考、也不夹输出上限，请求被服务端拒绝。
 */
export function withResolvedModelRef(input: LlmCallInput, resolved: ResolvedText): LlmCallInput {
  return input.model ? input : { ...input, model: `${resolved.providerId}::${resolved.modelName}` };
}

/**
 * 执行一次模型调用，负责把超时、取消和结束原因统一成 `LlmExecutionError`。
 *
 * 契约（D-022）：`purpose` 决定策略行，超时用 `DEFAULT_LLM_POLICIES[purpose].timeoutMs` 计时；
 * 实际输出上限取三者最小（`clampOutputTokens`）。取消来源有两处，都接在内部 controller 上：
 * 调用方的 `input.abortSignal` 与到点触发的定时器；前者已 abort 时在发请求前就失败。
 * 结束原因 `stop`/`tool_call` 之外都算失败（`length` → `output_limit`）。
 * 失败分类：策略超时 → `timeout` 并写诊断日志；调用方取消 → `cancelled`；其余 → `provider_error`，
 * 原始错误挂在 `cause` 上供计费区分 4xx 拒绝。失败回调只在这一轮没有记录过响应时调用一次。
 */
async function executeTextCall(
  input: LlmCallInput,
  resolved: ResolvedText,
  invoke: (input: LlmCallInput) => Promise<LlmResponse>,
  onResponse: (response: LlmResponse) => void,
  onFailure: (error: LlmExecutionError) => void,
  failureContext: { projectId: string; source: string; partialText: () => string },
): Promise<LlmResponse> {
  const purpose = input.purpose ?? "worker_text";
  const policy = DEFAULT_LLM_POLICIES[purpose];
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort(input.abortSignal?.reason);
  if (input.abortSignal?.aborted) {
    const executionError = new LlmExecutionError(
      "cancelled",
      "The model request was cancelled before it started.",
    );
    onFailure(executionError);
    throw executionError;
  }
  input.abortSignal?.addEventListener("abort", abortFromCaller, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`LLM call timed out after ${policy.timeoutMs}ms`));
  }, policy.timeoutMs);
  let responseRecorded = false;

  try {
    const response = await invoke({
      ...input,
      purpose,
      abortSignal: controller.signal,
      maxOutputTokens: clampOutputTokens(input.maxOutputTokens, resolved.maxOutputTokens, purpose),
    });
    const finishError = response.finishReason
      ? errorCodeForFinishReason(response.finishReason)
      : null;
    if (finishError) {
      throw new LlmExecutionError(
        finishError,
        finishError === "output_limit"
          ? `Model output reached ${clampOutputTokens(
              input.maxOutputTokens,
              resolved.maxOutputTokens,
              purpose,
            )} tokens before the ${purpose} result completed.`
          : `Model call ended with finish reason: ${response.finishReason}.`,
      );
    }
    onResponse(response);
    responseRecorded = true;
    return response;
  } catch (error) {
    if (error instanceof LlmExecutionError) {
      if (!responseRecorded) onFailure(error);
      throw error;
    }
    if (timedOut) {
      // 超时是唯一会写诊断日志的分支：这里可能有已流出的部分文本值得留档
      const executionError = new LlmExecutionError(
        "timeout",
        `Model request timed out after ${policy.timeoutMs}ms for ${purpose}.`,
      );
      recordLlmTimeoutDiagnostic({
        projectId: failureContext.projectId,
        source: failureContext.source,
        providerId: resolved.providerId,
        modelName: resolved.modelName,
        input,
        maxOutputTokens: clampOutputTokens(
          input.maxOutputTokens,
          resolved.maxOutputTokens,
          purpose,
        ),
        partialText: failureContext.partialText(),
        error: executionError,
      });
      onFailure(executionError);
      throw executionError;
    }
    if (input.abortSignal?.aborted) {
      const executionError = new LlmExecutionError("cancelled", "The model request was cancelled.");
      onFailure(executionError);
      throw executionError;
    }
    const executionError = new LlmExecutionError(
      "provider_error",
      error instanceof Error ? error.message : String(error),
      // 4xx 明确拒绝（除超时/冲突/限流）标成不可重试：任务中心据此落失败，而不是无限退避重挂。
      providerErrorAllowsRetry(error)
        ? retryDecision("provider_error")
        : { retry: false, maxRetries: 0, nextAction: "stop" },
    );
    // 保留底层 SDK 错误，让计费能识别「provider 明确拒绝」（HTTP 4xx）并释放预留。
    executionError.cause = error;
    onFailure(executionError);
    throw executionError;
  } finally {
    clearTimeout(timer);
    input.abortSignal?.removeEventListener("abort", abortFromCaller);
  }
}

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
} from "@markartland/agent";
import { type MarkArtLandDb, materializeForProvider, modelBindings } from "@markartland/db";
import { resolveTextModel } from "@markartland/providers";
import {
  type ProviderConfig,
  type ProviderDef,
  TEXT_GENERATION_TOKEN_LIMIT,
  newId,
} from "@markartland/shared";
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

export interface ResolvedText {
  model: LanguageModel;
  providerDef: ProviderDef;
  providerConfig: ProviderConfig;
  providerId: string;
  modelName: string;
  maxOutputTokens: number;
  /** Whose credentials this call actually used — decision-explainability for D1-D3. */
  matchedTier: ProviderConfigTier;
}

interface TextModelCandidate {
  def: ProviderDef;
  config: ProviderConfig;
  modelName: string;
  providerId: string;
}

export function encodeModelRef(providerId: string, modelName: string): string {
  return encodeModelRefLeaf(providerId, modelName);
}

function parseModelRef(modelRef?: string | null): {
  providerId: string | null;
  modelName: string | null;
} {
  return parseModelRefLeaf(modelRef);
}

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
 * Resolve a text LanguageModel from the provider configs enabled for
 * projectId's owner (personal connection first, system-shared fallback —
 * see docs/designs/2026-08-20-用户绑定LLM连接隔离.md). With a model name, the
 * matching provider wins; otherwise the first enabled provider's first text
 * model is used.
 */
export function resolveTextLlm(
  db: MarkArtLandDb,
  projectId: string,
  modelName?: string | null,
): ResolvedText {
  return resolveTextLlmForOwner(db, resolveOwnerIdForProject(db, projectId), modelName);
}

/**
 * Owner-scoped variant of {@link resolveTextLlm} for features that know the
 * owning user directly instead of through a project (e.g. creation threads in
 * a private scope, whose scope carries `ownerUserId` but no projectId).
 * `ownerId` may be null (unknown owner) — the same system-shared-only
 * visibility a missing project produces.
 */
export function resolveTextLlmForOwner(
  db: MarkArtLandDb,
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
    // Definitions are resolved per owner (D-005): a text model the user
    // registered themselves is a first-class target here, and another user's
    // definition is never visible so it can never be picked.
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
 * Preferred text model — model SELECTION is a SINGLE global source of truth:
 * global default binding (Settings → Model Services) → first enabled provider.
 *
 * The former project-level `projects.defaultTextModel` tier was removed: it
 * silently shadowed the global default, so switching the global text model had
 * no effect and conversations could flip provider mid-stream. A per-conversation
 * override lives solely in the agent dialog picker and is threaded as an
 * explicit per-turn model, never persisted as a project default.
 *
 * `projectId` is used to resolve the CREDENTIAL tier (personal connection →
 * system fallback) for whichever provider gets selected — see
 * docs/designs/2026-08-20-用户绑定LLM连接隔离.md. Model selection itself stays
 * global/unowned by any one user.
 */
export function defaultTextModelName(db: MarkArtLandDb, projectId: string): string | undefined {
  return defaultTextModelNameForOwner(db, resolveOwnerIdForProject(db, projectId));
}

/**
 * Owner-scoped variant of {@link defaultTextModelName} for callers that know
 * the owning user directly instead of through a project (e.g. private
 * creation threads — see {@link resolveTextLlmForOwner}). Every caller that
 * wants "the user's actual configured default text model" — not just
 * whichever enabled provider happens to sort first — must resolve a ref
 * through here before calling {@link resolveTextLlmForOwner}; passing no ref
 * silently drops the global default binding (D-004).
 */
export function defaultTextModelNameForOwner(
  db: MarkArtLandDb,
  ownerId: string | null,
): string | undefined {
  // The user's explicit default wins and is returned AS-IS: if its connection
  // went away, the call below must fail with connection_unavailable rather
  // than silently draining a paid official source (D-004).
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
 * Upper-bound unit estimate for one text call: every input character counts as
 * one token (CJK worst case — tokenizers never exceed it on natural text) plus
 * the clamped output ceiling. The quote is an authorization cap, never the bill.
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
 * Settled units from returned usage (prompt + completion, platform-unified
 * rate; provider input/output/cache USD detail keeps its own records). A
 * missing or all-zero usage is UNKNOWN — never billed as zero consumption.
 */
function actualTextUnits(response: LlmResponse): number | null {
  const usage = response.usage;
  if (!usage) return null;
  const total = (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  return total;
}

/**
 * LlmClient for agent sessions: bridges to the AI SDK and records every
 * call's token usage into the unified usage table. `innerOverride` exists for
 * tests that script the provider transport.
 */
export function buildRecordingLlmClient(
  db: MarkArtLandDb,
  projectId: string,
  source: string,
  innerOverride?: LlmClient,
  /**
   * Optional model-resolution override for callers that resolve the model
   * against an owner rather than the `projectId` above (e.g. private creation
   * threads — owner-scoped credentials, but no project to bill, so `projectId`
   * stays "" and the call runs uncharged). Receives the call's requested model
   * ref; defaults to the project-scoped `resolveTextLlm`.
   */
  resolveOverride?: (modelName?: string | null) => ResolvedText,
): LlmClient {
  const inner =
    innerOverride ?? new AiSdkClient((modelName) => resolveTextLlm(db, projectId, modelName).model);

  /**
   * Official-credit reservation/settlement around one execution (D-007). The
   * model and credentials are resolved ONCE by the caller and the billing
   * input is derived from that same snapshot, so an async config change can
   * never bill a different provider than the one actually called. Personal
   * connections and unlimited admins never reserve (withCreditCharge no-ops).
   */
  const runBilled = <T>(
    resolved: ResolvedText,
    input: LlmCallInput,
    execute: () => Promise<T>,
    actualUnits: (value: T) => number | null,
  ): Promise<T> => {
    // System-internal calls without a project (e.g. ComfyUI adaptation) have
    // no billable owner — they run uncharged like the unlimited admin tier.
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
      // usage accounting must never break the call path
    }
    // Full-fidelity audit of one model round: complete input AND output, so a
    // `length` truncation keeps every produced token rather than losing it.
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
      // failure auditing must never replace the original execution error
    }
    // Audit the failed round so the input that triggered the failure (and any
    // partial truncation reported via error.code === "output_limit") is kept.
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
      const prepared = await prepareProviderSkillUploadOptions(db, input, resolved);
      const collector = createLifecyclePerformanceCollector();
      const audited = withLifecycleAudit(prepared, resolved, source, collector);
      const timing = createModelTelemetryTiming();
      const response = await runWithLocalEndpointLease(resolved.providerId, () =>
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
      );
      response.performance = mergePerformance(collector.snapshot(), timing.snapshot());
      return response;
    },
    async stream(input, handlers) {
      const resolved = resolveTextLlm(db, projectId, input.model);
      const prepared = await prepareProviderSkillUploadOptions(db, input, resolved);
      const collector = createLifecyclePerformanceCollector();
      const audited = withLifecycleAudit(prepared, resolved, source, collector);
      const timing = createModelTelemetryTiming();
      let partialText = "";
      const observedHandlers: LlmStreamHandlers = {
        onTextDelta(delta) {
          partialText += delta;
          timing.markFirstOutput();
          handlers.onTextDelta?.(delta);
        },
        onReasoningDelta(delta) {
          timing.markFirstOutput();
          handlers.onReasoningDelta?.(delta);
        },
      };
      const response = await runWithLocalEndpointLease(resolved.providerId, () =>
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
      );
      response.performance = mergePerformance(collector.snapshot(), timing.snapshot());
      return response;
    },
  };
}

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
        // audit is an observer and must not affect the model call path
      }
      collector.observe(event);
      input.onLifecycleEvent?.(event);
    },
  };
}

export async function prepareProviderSkillUploadOptions(
  db: MarkArtLandDb,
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

interface ModelTelemetryTiming {
  readonly startedAt: number;
  markFirstOutput(): void;
  snapshot(): {
    durationMs: number;
    timeToFirstOutputMs: number | null;
  };
}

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

export interface LifecyclePerformanceSnapshot {
  stepDurationMs: number | null;
  toolDurationMs: number | null;
}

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
        // observer isolation: lifecycle payload drift must never break the call
      }
    },
    snapshot() {
      return { stepDurationMs, toolDurationMs };
    },
  };
}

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
    );
    // Keep the underlying SDK error reachable so billing can classify a
    // confirmed provider rejection (HTTP 4xx) and release the reservation.
    executionError.cause = error;
    onFailure(executionError);
    throw executionError;
  } finally {
    clearTimeout(timer);
    input.abortSignal?.removeEventListener("abort", abortFromCaller);
  }
}

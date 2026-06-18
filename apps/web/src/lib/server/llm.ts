import { AiSdkClient, type LlmClient } from "@markartland/agent";
import {
  type MarkArtLandDb,
  modelBindings,
  projects,
  providerConfigs,
  settings,
} from "@markartland/db";
import { BUILTIN_PROVIDERS, resolveTextModel } from "@markartland/providers";
import { AgentSettingsSchema, type ProviderConfig, type ProviderDef } from "@markartland/shared";
import type { LanguageModel } from "ai";
import { and, eq, isNull } from "drizzle-orm";
import { recordTextUsage } from "./usage";

export interface ResolvedText {
  model: LanguageModel;
  providerId: string;
  modelName: string;
}

const MODEL_REF_SEPARATOR = "::";

interface TextModelCandidate {
  def: ProviderDef;
  config: ProviderConfig;
  modelName: string;
  providerId: string;
}

export function encodeModelRef(providerId: string, modelName: string): string {
  return `${providerId}${MODEL_REF_SEPARATOR}${modelName}`;
}

function parseModelRef(modelRef?: string | null): {
  providerId: string | null;
  modelName: string | null;
} {
  if (!modelRef) return { providerId: null, modelName: null };
  const index = modelRef.indexOf(MODEL_REF_SEPARATOR);
  if (index === -1) return { providerId: null, modelName: modelRef };
  return {
    providerId: modelRef.slice(0, index) || null,
    modelName: modelRef.slice(index + MODEL_REF_SEPARATOR.length) || null,
  };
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
 * Resolve a text LanguageModel from the enabled provider configs. With a
 * model name, the matching provider wins; otherwise the first enabled
 * provider's first text model is used.
 */
export function resolveTextLlm(db: MarkArtLandDb, modelName?: string | null): ResolvedText {
  const configs = db.select().from(providerConfigs).where(eq(providerConfigs.enabled, true)).all();
  const match = resolveTextModelCandidate(
    configs.map((config) => ({ ...config, lastTestAt: null, lastTestOk: null })),
    BUILTIN_PROVIDERS,
    modelName,
  );
  if (match) {
    return {
      model: resolveTextModel(match.def, match.config, match.modelName),
      providerId: match.providerId,
      modelName: match.modelName,
    };
  }
  throw new Error(
    "No enabled text model. Open Settings → Model Connections, enable a text provider (e.g. DeepSeek) and add your API key.",
  );
}

/** Preferred text model: project default → global agent settings → provider default. */
export function defaultTextModelName(db: MarkArtLandDb, projectId: string): string | undefined {
  const configs = db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.enabled, true))
    .all()
    .map((config) => ({ ...config, lastTestAt: null, lastTestOk: null }));
  const resolveEnabledRef = (modelRef?: string | null): string | undefined => {
    const match = resolveTextModelCandidate(configs, BUILTIN_PROVIDERS, modelRef);
    return match ? encodeModelRef(match.providerId, match.modelName) : undefined;
  };

  const project = db
    .select({ defaultTextModel: projects.defaultTextModel })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const projectDefault = resolveEnabledRef(project?.defaultTextModel);
  if (projectDefault) return projectDefault;

  const row = db.select().from(settings).where(eq(settings.key, "agent_settings")).get();
  const parsed = AgentSettingsSchema.safeParse(row ? JSON.parse(row.value) : {});
  const agentDefault = resolveEnabledRef(parsed.success ? parsed.data.defaultTextModel : undefined);
  if (agentDefault) return agentDefault;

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
 * LlmClient for agent sessions: bridges to the AI SDK and records every
 * call's token usage into the unified usage table.
 */
export function buildRecordingLlmClient(
  db: MarkArtLandDb,
  projectId: string,
  source: string,
): LlmClient {
  const inner = new AiSdkClient((modelName) => resolveTextLlm(db, modelName).model);
  const record = (
    model: string | undefined,
    usage: Parameters<typeof recordTextUsage>[1]["usage"],
  ) => {
    try {
      const resolved = resolveTextLlm(db, model);
      recordTextUsage(db, {
        projectId,
        source,
        providerId: resolved.providerId,
        model: resolved.modelName,
        usage,
      });
    } catch {
      // usage accounting must never break the call path
    }
  };

  return {
    async call(input) {
      const response = await inner.call(input);
      record(input.model, response.usage);
      return response;
    },
    async stream(input, handlers) {
      const response = await inner.stream(input, handlers);
      record(input.model, response.usage);
      return response;
    },
  };
}

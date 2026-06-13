import { AiSdkClient, type LlmClient } from "@markartland/agent";
import { type MarkArtLandDb, projects, providerConfigs, settings } from "@markartland/db";
import { BUILTIN_PROVIDERS, resolveTextModel } from "@markartland/providers";
import { AgentSettingsSchema } from "@markartland/shared";
import type { LanguageModel } from "ai";
import { eq } from "drizzle-orm";
import { recordTextUsage } from "./usage";

export interface ResolvedText {
  model: LanguageModel;
  providerId: string;
  modelName: string;
}

/**
 * Resolve a text LanguageModel from the enabled provider configs. With a
 * model name, the matching provider wins; otherwise the first enabled
 * provider's first text model is used.
 */
export function resolveTextLlm(db: MarkArtLandDb, modelName?: string | null): ResolvedText {
  const configs = db.select().from(providerConfigs).where(eq(providerConfigs.enabled, true)).all();
  for (const config of configs) {
    const def = BUILTIN_PROVIDERS.find((p) => p.id === config.providerId);
    if (!def) continue;
    const textModels = def.models.filter((m) => m.kind === "text");
    const match = modelName ? textModels.find((m) => m.modelName === modelName) : textModels[0];
    if (match) {
      return {
        model: resolveTextModel(
          def,
          { ...config, lastTestAt: null, lastTestOk: null },
          match.modelName,
        ),
        providerId: def.id,
        modelName: match.modelName,
      };
    }
  }
  throw new Error(
    "No enabled text model. Open Settings → Model Connections, enable a text provider (e.g. DeepSeek) and add your API key.",
  );
}

/** Preferred text model: project default → global agent settings → provider default. */
export function defaultTextModelName(db: MarkArtLandDb, projectId: string): string | undefined {
  const project = db
    .select({ defaultTextModel: projects.defaultTextModel })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (project?.defaultTextModel) return project.defaultTextModel;
  const row = db.select().from(settings).where(eq(settings.key, "agent_settings")).get();
  const parsed = AgentSettingsSchema.safeParse(row ? JSON.parse(row.value) : {});
  return parsed.success ? (parsed.data.defaultTextModel ?? undefined) : undefined;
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

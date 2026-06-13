import {
  type ModelDef,
  type ModelKind,
  type ProviderConfig,
  type ProviderDef,
  ProviderDefSchema,
} from "@markartland/shared";

/**
 * Provider registry. Definitions are pure data validated against the closed
 * ProviderDefSchema — adding a provider can never execute code. Behavior is
 * selected via the `transport` enum, whose implementations live in this
 * package only (the sandbox boundary).
 */
export class ProviderRegistry {
  private defs = new Map<string, ProviderDef>();
  private configs = new Map<string, ProviderConfig>();

  registerDef(raw: unknown): ProviderDef {
    const def = ProviderDefSchema.parse(raw);
    this.defs.set(def.id, def);
    return def;
  }

  setConfig(config: ProviderConfig): void {
    if (!this.defs.has(config.providerId)) {
      throw new Error(`Unknown provider: ${config.providerId}`);
    }
    this.configs.set(config.providerId, config);
  }

  getDef(providerId: string): ProviderDef | undefined {
    return this.defs.get(providerId);
  }

  getConfig(providerId: string): ProviderConfig | undefined {
    return this.configs.get(providerId);
  }

  allDefs(): ProviderDef[] {
    return [...this.defs.values()];
  }

  /** All enabled models of a kind across enabled providers. */
  enabledModels(kind: ModelKind): { providerId: string; model: ModelDef }[] {
    const out: { providerId: string; model: ModelDef }[] = [];
    for (const def of this.defs.values()) {
      const config = this.configs.get(def.id);
      if (!config?.enabled) continue;
      for (const model of def.models) {
        if (model.kind !== kind) continue;
        if (config.enabledModels.length > 0 && !config.enabledModels.includes(model.modelName)) {
          continue;
        }
        out.push({ providerId: def.id, model });
      }
    }
    return out;
  }

  /** Validate required inputs are present before a provider can be used. */
  validateConfig(providerId: string): { ok: boolean; missing: string[] } {
    const def = this.defs.get(providerId);
    const config = this.configs.get(providerId);
    if (!def || !config) return { ok: false, missing: ["config"] };
    const missing = def.inputs
      .filter((i) => i.required && !config.inputValues[i.key])
      .map((i) => i.key);
    return { ok: missing.length === 0, missing };
  }
}
